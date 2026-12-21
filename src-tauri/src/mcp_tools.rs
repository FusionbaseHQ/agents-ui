use crate::api_handlers::{self, HandlerContext};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use tokio::sync::Notify;

// ── Output buffer types ──

#[derive(Default)]
pub struct OutputBuffer {
    chunks: VecDeque<Arc<String>>,
    first_byte: usize,
    pub total_bytes: usize,
    /// True if eviction dropped output since the last read — surfaced to the
    /// reader so truncation is never silent.
    pub overflowed: bool,
}

const MAX_BUFFER_BYTES: usize = 200 * 1024; // 200KB per session

impl OutputBuffer {
    pub fn append(&mut self, text: Arc<String>) {
        let len = text.len();
        if len == 0 {
            return;
        }
        // A shell may echo every keystroke separately. Pack tiny writes
        // without cloning a large string shared with the PTY or API.
        if let Some(page) = self.chunks.back_mut().filter(|tail| {
            len <= 64
                && tail.len() + len <= 4096
                && (tail.len() <= 64 || Arc::strong_count(tail) == 1)
        }) {
            Arc::make_mut(page).push_str(&text);
        } else {
            self.chunks.push_back(text);
        }
        self.total_bytes += len;
        // The MCP reader has a separate, explicitly bounded history. Keep
        // the most recent complete UTF-8 suffix even for oversized writes.
        while self.total_bytes > MAX_BUFFER_BYTES {
            self.overflowed = true;
            let first = self.chunks.front().unwrap();
            let mut end = (self.first_byte + self.total_bytes - MAX_BUFFER_BYTES).min(first.len());
            while !first.is_char_boundary(end) {
                end += 1;
            }
            self.total_bytes -= end - self.first_byte;
            if end == first.len() {
                self.chunks.pop_front();
                self.first_byte = 0;
            } else {
                self.first_byte = end;
            }
        }
    }

    fn into_text(self, raw: bool) -> String {
        let mut text = String::with_capacity(self.total_bytes);
        for (i, chunk) in self.chunks.into_iter().enumerate() {
            let start = if i == 0 { self.first_byte } else { 0 };
            text.push_str(&chunk[start..]);
        }
        let overflowed = self.overflowed;
        let text = if raw || !text.contains('\x1b') {
            text
        } else {
            strip_ansi(&text)
        };
        if overflowed {
            format!("[note: output buffer overflowed; oldest output was dropped]\n{text}")
        } else {
            text
        }
    }
}

// A burst from one PTY must not overrun another PTY's event subscription.
// Append directly to the owning session. The shard lock protects only
// buffer ownership and waiter registration, never parsing, IPC or an await.
#[derive(Default)]
pub struct SessionBuffers<B> {
    shards: [std::sync::Mutex<SessionShard<B>>; 32],
    hasher: std::hash::RandomState,
}

#[derive(Default)]
struct SessionShard<B> {
    buffers: HashMap<String, B>,
    waiters: HashMap<String, (Arc<Notify>, usize)>,
}

struct SessionWait<'a, B> {
    shard: &'a std::sync::Mutex<SessionShard<B>>,
    id: &'a str,
    ready: Arc<Notify>,
}

impl<B> Drop for SessionWait<'_, B> {
    fn drop(&mut self) {
        let mut shard = self.shard.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, count)) = shard.waiters.get_mut(self.id) {
            *count -= 1;
            if *count == 0 {
                shard.waiters.remove(self.id);
            }
        }
    }
}

impl<B: Default> SessionBuffers<B> {
    fn shard(&self, id: &str) -> &std::sync::Mutex<SessionShard<B>> {
        use std::hash::BuildHasher;
        &self.shards[self.hasher.hash_one(id) as usize % self.shards.len()]
    }

    fn publish(&self, id: &str, append: impl FnOnce(&mut B)) {
        let ready = {
            let mut shard = self.shard(id).lock().unwrap_or_else(|e| e.into_inner());
            if let Some(buffer) = shard.buffers.get_mut(id) {
                append(buffer);
            } else {
                let mut buffer = B::default();
                append(&mut buffer);
                shard.buffers.insert(id.to_owned(), buffer);
            }
            shard.waiters.get(id).map(|(notify, _)| notify.clone())
        };
        if let Some(ready) = ready {
            ready.notify_waiters();
        }
    }

    fn take(&self, id: &str) -> Option<B> {
        self.shard(id)
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .buffers
            .remove(id)
    }

    pub fn contains(&self, id: &str) -> bool {
        self.shard(id)
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .buffers
            .contains_key(id)
    }

    pub fn discard(&self, id: &str) {
        drop(self.take(id));
    }

    async fn receive<T>(
        &self,
        id: &str,
        deadline: std::time::Instant,
        take: impl Fn() -> Option<T>,
    ) -> Option<T> {
        if let Some(item) = take() {
            return Some(item);
        }
        let shard = self.shard(id);
        let subscription = {
            let mut state = shard.lock().unwrap_or_else(|e| e.into_inner());
            let (ready, count) = state.waiters.entry(id.to_owned()).or_default();
            *count += 1;
            SessionWait {
                shard,
                id,
                ready: ready.clone(),
            }
        };
        loop {
            let notified = subscription.ready.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            // Check after registration, and take atomically. Two consumers
            // racing for one reply must not both claim the same bytes.
            if let Some(item) = take() {
                return Some(item);
            }
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() || tokio::time::timeout(remaining, notified).await.is_err() {
                return take();
            }
        }
    }
}

pub type OutputBuffers = SessionBuffers<OutputBuffer>;

impl OutputBuffers {
    pub fn append(&self, id: &str, text: Arc<String>) {
        if !text.is_empty() {
            self.publish(id, |buffer| buffer.append(text));
        }
    }

    pub fn read(&self, id: &str, raw: bool) -> String {
        self.take(id).map(|b| b.into_text(raw)).unwrap_or_default()
    }

    async fn wait(&self, id: &str, deadline: std::time::Instant) -> String {
        self.receive(id, deadline, || self.take(id))
            .await
            .map(|buffer| buffer.into_text(false))
            .unwrap_or_default()
    }
}

// One command queue per terminal, owned by a single MCP server instance.
// Read the fields only when a consumer claims a result. The bridge and
// socket subscribers can share the original (potentially large) JSON.
const MAX_COMPLETIONS_PER_SESSION: usize = 50;
type IdleWaiters = std::sync::Mutex<HashMap<String, VecDeque<tokio::sync::oneshot::Sender<u64>>>>;

#[derive(Default)]
pub struct ShellInbox {
    completions: SessionBuffers<VecDeque<Arc<Value>>>,
    idle: IdleWaiters,
}

struct IdleRegistration<'a> {
    waiters: &'a IdleWaiters,
    id: &'a str,
}

impl Drop for IdleRegistration<'_> {
    fn drop(&mut self) {
        let mut map = self.waiters.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(waiters) = map.get_mut(self.id) {
            waiters.retain(|tx| !tx.is_closed());
            if waiters.is_empty() {
                map.remove(self.id);
            }
        }
    }
}

impl ShellInbox {
    pub fn finish(&self, id: &str, data: Arc<Value>) {
        self.completions.publish(id, |entries| {
            if entries.len() == MAX_COMPLETIONS_PER_SESSION {
                entries.pop_front();
            }
            entries.push_back(data);
        });
    }

    fn pop(&self, id: &str) -> Option<Arc<Value>> {
        let mut shard = self
            .completions
            .shard(id)
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let entries = shard.buffers.get_mut(id)?;
        let item = entries.pop_front();
        if entries.is_empty() {
            shard.buffers.remove(id);
        }
        item
    }

    pub async fn completion(&self, id: &str, deadline: std::time::Instant) -> Option<Arc<Value>> {
        self.completions
            .receive(id, deadline, || self.pop(id))
            .await
    }

    pub fn prompt(&self, id: &str, timestamp: u64) {
        let mut map = self.idle.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(waiters) = map.get_mut(id) {
            while let Some(tx) = waiters.pop_front() {
                if tx.send(timestamp).is_ok() {
                    break;
                }
            }
        }
    }

    // wait_for_idle waits for a new prompt. Never retain prompts when no
    // request is pending, or let a new request clear another waiter's reply.
    pub async fn wait_for_idle(&self, id: &str, deadline: std::time::Instant) -> Option<u64> {
        let _registration = IdleRegistration {
            waiters: &self.idle,
            id,
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.idle
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(id.to_owned())
            .or_default()
            .push_back(tx);
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        tokio::time::timeout(remaining, rx).await.ok()?.ok()
    }

    pub fn discard(&self, id: &str) {
        self.completions.discard(id);
        self.idle
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CommandCompletion<'a> {
    command: Option<&'a str>,
    exit_code: Option<i64>,
    output: Option<&'a str>,
    duration_ms: Option<i64>,
}

fn completion_text(data: &Value) -> String {
    let result = CommandCompletion {
        command: data.get("command").and_then(Value::as_str),
        exit_code: data.get("exitCode").and_then(Value::as_i64),
        output: data.get("output").and_then(Value::as_str),
        duration_ms: data.get("durationMs").and_then(Value::as_i64),
    };
    serde_json::to_string_pretty(&result).unwrap_or_default()
}

pub fn strip_ansi(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            // Skip ESC sequences
            if let Some(&next) = chars.peek() {
                if next == '[' {
                    chars.next(); // consume '['
                    // Read until we hit a letter (final byte of CSI sequence)
                    while let Some(&c) = chars.peek() {
                        chars.next();
                        if c.is_ascii_alphabetic() || c == '~' {
                            break;
                        }
                    }
                } else if next == ']' {
                    chars.next(); // consume ']'
                    // OSC sequence: read until ST (ESC \ or BEL)
                    while let Some(&c) = chars.peek() {
                        chars.next();
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' {
                            if let Some(&n) = chars.peek() {
                                if n == '\\' {
                                    chars.next();
                                    break;
                                }
                            }
                        }
                    }
                } else if next == '(' || next == ')' {
                    chars.next(); // consume designator
                    chars.next(); // consume charset
                } else {
                    chars.next(); // consume single char after ESC
                }
            }
        } else {
            result.push(ch);
        }
    }
    result
}

// ── Tool definition ──

pub fn tool_list() -> Vec<Value> {
    vec![
        // Sessions
        tool_def("list_sessions", "List all active terminal sessions in the workspace. Returns session IDs, names, working directories, and status. Use projectId to filter sessions belonging to a specific project.", json!({
            "type": "object",
            "properties": {
                "projectId": { "type": "string", "description": "Filter by project ID" }
            }
        })),
        tool_def("get_session", "Get detailed information about a specific terminal session, including its name, working directory, process status, and associated project.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "Session ID" }
            },
            "required": ["sessionId"]
        })),
        tool_def("create_session", "Create a new terminal session (PTY shell) in a project. Opens a ready-to-use shell. Use send_command to execute commands in it, and wait_for_output to capture results.", json!({
            "type": "object",
            "properties": {
                "projectId": { "type": "string", "description": "Project ID to create session in" },
                "name": { "type": "string", "description": "Session name" },
                "command": { "type": "string", "description": "Initial command to run on session start" },
                "cwd": { "type": "string", "description": "Working directory for the shell" }
            },
            "required": ["projectId"]
        })),
        tool_def("close_session", "Close and terminate a terminal session. The session's shell process is killed and removed from the workspace.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "Session ID" }
            },
            "required": ["sessionId"]
        })),
        tool_def("rename_session", "Rename a terminal session. Use this after inspecting the session output so the name reflects the work currently happening in that terminal.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "Session ID" },
                "name": { "type": "string", "description": "New semantic session name" }
            },
            "required": ["sessionId", "name"]
        })),
        tool_def("write_to_session", "Write raw data (keystrokes/text) directly to a session's terminal PTY. IMPORTANT: To execute a command, you MUST append \\r at the end (e.g. \"ls\\r\"). Without \\r the text is typed but not submitted. Prefer send_command for running commands.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "Session ID" },
                "data": { "type": "string", "description": "Data to write. Use \\r for Enter/Return, \\n for newline, \\t for tab. Example: to run 'ls -la', send \"ls -la\\r\"" }
            },
            "required": ["sessionId", "data"]
        })),
        tool_def("send_command", "Execute a shell command in a terminal session. Sends the command text followed by Enter to submit it. This is the preferred way to run commands. Use wait_for_output or read_session_output afterward to capture results.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "Session ID" },
                "command": { "type": "string", "description": "The command to execute (e.g. \"ls -la\", \"git status\"). Enter is sent automatically." }
            },
            "required": ["sessionId", "command"]
        })),
        tool_def("read_session_output", "Read and consume buffered terminal output from a session. Returns all output since the last read. The buffer is cleared after reading. Use raw=true to preserve ANSI escape codes for color/formatting.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "Session ID" },
                "raw": { "type": "boolean", "description": "If true, return raw output with ANSI escape codes. Default: false (stripped)" }
            },
            "required": ["sessionId"]
        })),
        tool_def("wait_for_output", "Wait for new terminal output from a session, with configurable timeout. Blocks until output is available or timeout expires. Use after send_command to capture command results. Returns the output text.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "Session ID" },
                "timeout": { "type": "number", "description": "Max wait time in milliseconds (default: 5000)" }
            },
            "required": ["sessionId"]
        })),
        tool_def("activate_session", "Bring a terminal session into focus in the UI. Switches the visible terminal to this session so the user can see its output.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "Session ID" }
            },
            "required": ["sessionId"]
        })),
        // Projects
        tool_def("list_projects", "List all projects in the workspace. Returns project IDs, titles, and base paths. Projects are containers that group terminal sessions together.", json!({
            "type": "object",
            "properties": {}
        })),
        tool_def("create_project", "Create a new project in the workspace. A project groups related terminal sessions and has an optional base directory path for file operations.", json!({
            "type": "object",
            "properties": {
                "title": { "type": "string", "description": "Project title" },
                "basePath": { "type": "string", "description": "Base directory path for the project" },
                "sshTarget": { "type": "string", "description": "SSH host alias or user@host for SSH-based projects. When set, new terminals open SSH sessions to this host." },
                "sshRemotePath": { "type": "string", "description": "Remote working directory on the SSH host. Used as the default directory for new SSH sessions." },
                "previewUrl": { "type": "string", "description": "URL of the project's running app, e.g. its dev server (http://localhost:3000). Shown as an \"Open in Browser\" button in the app's toolbar." }
            },
            "required": ["title"]
        })),
        tool_def("get_project", "Get detailed information about a specific project, including its title, base path, and associated sessions.", json!({
            "type": "object",
            "properties": {
                "projectId": { "type": "string", "description": "Project ID" }
            },
            "required": ["projectId"]
        })),
        tool_def("update_project", "Update a project's title, base path, SSH settings, or preview URL.", json!({
            "type": "object",
            "properties": {
                "projectId": { "type": "string", "description": "Project ID" },
                "title": { "type": "string", "description": "New project title" },
                "basePath": { "type": "string", "description": "New base directory path" },
                "sshTarget": { "type": ["string", "null"], "description": "SSH host alias or user@host. Set to null to convert back to a local project." },
                "sshRemotePath": { "type": ["string", "null"], "description": "Remote working directory on the SSH host." },
                "previewUrl": { "type": ["string", "null"], "description": "URL of the project's running app, e.g. its dev server (http://localhost:3000). Shown as an \"Open in Browser\" button in the app's toolbar. Set to null to remove it." }
            },
            "required": ["projectId"]
        })),
        tool_def("delete_project", "Delete a project and all its associated sessions from the workspace.", json!({
            "type": "object",
            "properties": {
                "projectId": { "type": "string", "description": "Project ID" }
            },
            "required": ["projectId"]
        })),
        tool_def("activate_project", "Switch the active project in the UI. Brings the project's sessions into view.", json!({
            "type": "object",
            "properties": {
                "projectId": { "type": "string", "description": "Project ID" }
            },
            "required": ["projectId"]
        })),
        tool_def("reorder_projects", "Reorder projects in the sidebar by providing the full list of project IDs in the desired display order.", json!({
            "type": "object",
            "properties": {
                "projectIds": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Ordered list of all project IDs"
                }
            },
            "required": ["projectIds"]
        })),
        // SSH
        tool_def("ssh_connect", "Connect to a remote host via SSH and create a terminal session for it. Opens an SSH connection in a new PTY session. Use send_command to run remote commands.", json!({
            "type": "object",
            "properties": {
                "projectId": { "type": "string", "description": "Project ID" },
                "target": { "type": "string", "description": "SSH target (user@host)" },
                "remoteDir": { "type": "string", "description": "Remote working directory to start in" },
                "name": { "type": "string", "description": "Session name" }
            },
            "required": ["projectId", "target"]
        })),
        tool_def("ssh_list_hosts", "List available SSH hosts from the user's ~/.ssh/config. Returns host aliases that can be used with ssh_connect.", json!({
            "type": "object",
            "properties": {}
        })),
        // Files — Local
        tool_def("list_files", "List files and directories at a local path. Returns names, types (file/directory), and sizes. Useful for browsing the project file tree.", json!({
            "type": "object",
            "properties": {
                "root": { "type": "string", "description": "Root directory (absolute path)" },
                "path": { "type": "string", "description": "Relative path within root to list" }
            },
            "required": ["root", "path"]
        })),
        tool_def("read_file", "Read the full contents of a local text file. Returns the file content as a string.", json!({
            "type": "object",
            "properties": {
                "root": { "type": "string", "description": "Root directory (absolute path)" },
                "path": { "type": "string", "description": "Relative file path within root" }
            },
            "required": ["root", "path"]
        })),
        tool_def("write_file", "Write content to a local text file. Creates the file if it doesn't exist, or overwrites if it does.", json!({
            "type": "object",
            "properties": {
                "root": { "type": "string", "description": "Root directory (absolute path)" },
                "path": { "type": "string", "description": "Relative file path within root" },
                "content": { "type": "string", "description": "File content to write" }
            },
            "required": ["root", "path", "content"]
        })),
        // Files — SSH
        tool_def("ssh_files_list", "List files and directories on a remote SSH host. Requires an active SSH connection to the host.", json!({
            "type": "object",
            "properties": {
                "host": { "type": "string", "description": "SSH host (from ssh_list_hosts or ssh_connect)" },
                "root": { "type": "string", "description": "Root directory on remote host" },
                "path": { "type": "string", "description": "Relative path within root to list" }
            },
            "required": ["host", "root", "path"]
        })),
        tool_def("ssh_files_read", "Read the contents of a text file on a remote SSH host.", json!({
            "type": "object",
            "properties": {
                "host": { "type": "string", "description": "SSH host" },
                "root": { "type": "string", "description": "Root directory on remote host" },
                "path": { "type": "string", "description": "Relative file path within root" }
            },
            "required": ["host", "root", "path"]
        })),
        tool_def("ssh_files_write", "Write content to a text file on a remote SSH host. Creates or overwrites the file.", json!({
            "type": "object",
            "properties": {
                "host": { "type": "string", "description": "SSH host" },
                "root": { "type": "string", "description": "Root directory on remote host" },
                "path": { "type": "string", "description": "Relative file path within root" },
                "content": { "type": "string", "description": "File content to write" }
            },
            "required": ["host", "root", "path", "content"]
        })),
        // File viewer / embedded browser tabs
        tool_def("list_file_viewer_tabs", "List open file-viewer/editor tabs and embedded browser tabs. This is not for terminal sessions; use list_sessions for terminal tabs. Returns tab IDs, active tab, file paths, browser URLs, viewer modes, dirty state, and loading/errors.", json!({
            "type": "object",
            "properties": {}
        })),
        tool_def("open_file_viewer_tab", "Open a file-viewer/editor tab or embedded browser tab. Use kind=file with path to show a file, or kind=browser with url to open an embedded browser tab. This does not create terminal sessions.", json!({
            "type": "object",
            "properties": {
                "kind": { "type": "string", "enum": ["file", "browser"], "description": "Tab kind to open" },
                "path": { "type": "string", "description": "File path for kind=file" },
                "url": { "type": "string", "description": "URL for kind=browser" },
                "title": { "type": "string", "description": "Optional browser tab title" },
                "mode": { "type": "string", "enum": ["auto", "text", "image", "model", "media", "bytes", "markdown", "json", "csv", "xlsx"], "description": "File viewer mode for kind=file" }
            },
            "required": ["kind"]
        })),
        tool_def("focus_file_viewer_tab", "Focus an open file-viewer/editor or embedded browser tab by tabId. Browser tab IDs look like browser://1; browser labels like browser-1 are also accepted.", json!({
            "type": "object",
            "properties": {
                "tabId": { "type": "string", "description": "File-viewer/editor tab ID, file path, browser tab ID, or browser label" }
            },
            "required": ["tabId"]
        })),
        tool_def("close_file_viewer_tab", "Close an open file-viewer/editor or embedded browser tab. Pass force=true to close locked tabs or discard unsaved editor changes.", json!({
            "type": "object",
            "properties": {
                "tabId": { "type": "string", "description": "File-viewer/editor tab ID, file path, browser tab ID, or browser label" },
                "force": { "type": "boolean", "description": "Close locked or dirty tabs" }
            },
            "required": ["tabId"]
        })),
        tool_def("browser_navigate", "Navigate an embedded browser tab inside the file-viewer area. If tabId is omitted, the active browser tab is used, or a new browser tab is opened when the file viewer/editor is not mounted.", json!({
            "type": "object",
            "properties": {
                "tabId": { "type": "string", "description": "Optional browser tab ID or label" },
                "url": { "type": "string", "description": "Destination URL" },
                "activate": { "type": "boolean", "description": "Whether to focus the browser tab. Default: true" }
            },
            "required": ["url"]
        })),
        tool_def("browser_action", "Run a navigation action in an embedded browser tab.", json!({
            "type": "object",
            "properties": {
                "tabId": { "type": "string", "description": "Optional browser tab ID or label" },
                "action": { "type": "string", "enum": ["back", "forward", "reload"], "description": "Browser action" }
            },
            "required": ["action"]
        })),
        tool_def("browser_snapshot", "Get embedded browser tab state, including active browser tab, labels, and URLs. Pass tabId to inspect one browser tab.", json!({
            "type": "object",
            "properties": {
                "tabId": { "type": "string", "description": "Optional browser tab ID or label" }
            }
        })),
        tool_def("file_viewer_snapshot", "Get active tab metadata, playback and frame information for media, geometry budget, textures, warnings and clips for a loaded 3D model, or current unsaved editor text. Pass maxContentLength to cap returned text.", json!({
            "type": "object",
            "properties": {
                "tabId": { "type": "string", "description": "Optional file tab ID/path" },
                "path": { "type": "string", "description": "Optional file path" },
                "maxContentLength": { "type": "number", "description": "Maximum text characters to return for editable text tabs (default: 20000, max: 200000)" }
            }
        })),
        tool_def("render_model_sheet", "Inspect a GLB, glTF, OBJ, STL, PLY, FBX or OFF model. Returns a four-view PNG as MCP image content plus budget, dimensions, texture, warning and clip metadata. Defaults to the active model's shading and pose or PBR and rest pose for an unopened file. Preserves the live camera and playback.", json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "path": { "type": "string", "description": "Absolute or relative model path within the current workspace folder" },
                "tabId": { "type": "string", "description": "Open model tab ID instead of path" },
                "size": { "type": "integer", "minimum": 512, "maximum": 2048, "default": 1280, "description": "Full square PNG edge in pixels" },
                "layout": { "type": "string", "enum": ["orthographic", "turntable"], "description": "Front, Back, Left and Iso by default, or four turntable angles" },
                "shading": { "type": "string", "enum": ["pbr", "matcap", "wireframe", "normals", "uv"] },
                "upAxis": { "type": "string", "enum": ["X", "Y", "Z"] },
                "sourceUnit": { "type": "string", "enum": ["m", "cm", "mm", "in"], "description": "Assume this source unit for unitless models only" },
                "skeleton": { "type": "boolean", "description": "Overlay the skeleton" },
                "clip": { "oneOf": [{"type":"string"}, {"type":"integer", "minimum":0}], "description": "glTF clip name or zero-based index" },
                "time": { "type": "number", "minimum": 0, "description": "Seconds within the selected clip" }
            }
        })),
        tool_def("capture_screenshot", "Capture a PNG screenshot from the active file-viewer or embedded-browser visual surface and return it as MCP image content plus JSON metadata. Supports images, decoded video frames, 3D viewports, rendered PDF pages, and browser tabs. Browser screenshots use native WKWebView capture on macOS, so they capture only the browser viewport and do not require Screen Recording permission. If the target is closed, hidden, loading, or replaced during capture, the tool returns structured failure text with a recovery hint.", json!({
            "type": "object",
            "properties": {
                "target": { "type": "string", "enum": ["file_viewer", "browser"], "description": "Capture target. Defaults to the active file-viewer/browser tab." },
                "tabId": { "type": "string", "description": "Optional file-viewer tab ID/path or browser tab ID/label" },
                "path": { "type": "string", "description": "Optional file path for a file-viewer tab" },
                "maxWidth": { "type": "number", "description": "Maximum output PNG width in pixels (default 1600, max 4096)" },
                "maxHeight": { "type": "number", "description": "Maximum output PNG height in pixels (default 1600, max 4096)" }
            }
        })),
        // Prompts
        tool_def("list_prompts", "List all saved command prompts/snippets. Prompts are reusable command templates that can be sent to terminal sessions.", json!({
            "type": "object",
            "properties": {}
        })),
        tool_def("send_prompt", "Send a saved prompt or direct content to a terminal session. Can send by prompt ID (for saved prompts) or by providing content directly.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "Session ID to send the prompt to" },
                "promptId": { "type": "string", "description": "Prompt ID of a saved prompt to send" },
                "content": { "type": "string", "description": "Direct content to send (alternative to promptId)" },
                "mode": { "type": "string", "description": "Send mode" }
            },
            "required": ["sessionId"]
        })),
        // UI / App
        tool_def("get_app_info", "Get application info including version, platform, and runtime details.", json!({
            "type": "object",
            "properties": {}
        })),
        tool_def("get_ui_state", "Get the current UI state including the active session, active project, theme, visible panels, and window layout.", json!({
            "type": "object",
            "properties": {}
        })),
        tool_def("get_theme", "Get the current UI theme.", json!({
            "type": "object",
            "properties": {}
        })),
        tool_def("set_theme", "Set the UI theme. Available themes: dawn, sepia, ember, slate, midnight, cobalt, neon, forest.", json!({
            "type": "object",
            "properties": {
                "theme": { "type": "string", "description": "Theme name (dawn, sepia, ember, slate, midnight, cobalt, neon, forest)" }
            },
            "required": ["theme"]
        })),
        // Shell integration
        tool_def("wait_for_command_complete", "Wait for a shell command to finish executing (detected via OSC 133 shell integration markers). Blocks until the command's exit marker fires or timeout expires. Returns structured result with command text, exit code, output, and duration. Requires shell integration to be active in the session.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "Session ID" },
                "timeout": { "type": "number", "description": "Max wait time in milliseconds (default: 30000)" }
            },
            "required": ["sessionId"]
        })),
        tool_def("get_command_history", "Get recent completed command results from a session (via OSC 133 shell integration). Returns an array of structured results with command text, exit code, output, and duration.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "Session ID" },
                "limit": { "type": "number", "description": "Max number of results to return (default: 20)" }
            },
            "required": ["sessionId"]
        })),
        tool_def("get_last_command_result", "Get the most recent completed command result from a session (via OSC 133 shell integration). Returns a single structured result with command text, exit code, output, and duration, or null if no commands have completed.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "Session ID" }
            },
            "required": ["sessionId"]
        })),
        // Agent assistance
        tool_def("read_screen", "Read the visible terminal viewport content. Returns the currently displayed text, dimensions, and cursor position. Useful for understanding what the user or a running program is showing right now.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "Session ID" }
            },
            "required": ["sessionId"]
        })),
        tool_def("read_scrollback", "Read lines from the terminal scrollback buffer. Returns historical output that has scrolled off the visible viewport. Use offset to page through history.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "Session ID" },
                "lines": { "type": "number", "description": "Number of lines to read (default: 100)" },
                "offset": { "type": "number", "description": "Line offset from the end of the buffer. 0 = most recent lines (default: 0)" }
            },
            "required": ["sessionId"]
        })),
        tool_def("get_session_status", "Get the current status of a terminal session including the shell program (e.g. nu, zsh), shell state (idle/running/unknown), working directory, and exit info. Uses OSC 133 shell integration markers when available. Note: nu shell may report 'idle' during blocking builtins like sleep — use read_screen to verify.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "Session ID" }
            },
            "required": ["sessionId"]
        })),
        tool_def("send_signal", "Send a control signal to a terminal session. Sends the corresponding control character to the PTY: SIGINT (Ctrl+C), EOF (Ctrl+D), SIGTSTP (Ctrl+Z), SIGQUIT (Ctrl+\\). Works in any shell.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "Session ID" },
                "signal": { "type": "string", "enum": ["SIGINT", "EOF", "SIGTSTP", "SIGQUIT"], "description": "Signal to send" }
            },
            "required": ["sessionId", "signal"]
        })),
        tool_def("wait_for_idle", "Wait for a terminal session to return to an idle shell prompt. Blocks until an OSC 133 'A' (prompt start) marker is received or timeout expires. Requires shell integration. Note: nu shell may not re-emit prompt markers after SIGINT — if this times out, fall back to polling get_session_status.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "Session ID" },
                "timeout": { "type": "number", "description": "Max wait time in milliseconds (default: 30000)" }
            },
            "required": ["sessionId"]
        })),
        // VNC remote desktop
        tool_def("vnc_connect", "Open a VNC remote desktop session in a project. Supports Direct TCP, Direct TLS (vncs://), macOS Screen Sharing (Apple DH), VeNCrypt X.509, and SSH tunneling via ssh -W.", json!({
            "type": "object",
            "properties": {
                "host": { "type": "string", "description": "VNC host, IP, or vnc(s)://host:port (use 127.0.0.1 when tunneling via SSH)" },
                "port": { "type": "number", "description": "VNC port (default 5900) or display number 0-99" },
                "sshTarget": { "type": "string", "description": "Optional SSH host alias or user@host to tunnel VNC through via ssh -W" },
                "tls": { "type": "boolean", "description": "Enable Direct TLS before RFB handshake (vncs://)" },
                "username": { "type": "string", "description": "Optional username (e.g. for macOS Screen Sharing or VeNCrypt Plain)" },
                "password": { "type": "string", "description": "Optional VNC password" },
                "projectId": { "type": "string", "description": "Target project ID (defaults to active project)" },
                "name": { "type": "string", "description": "Optional session display name" },
                "viewOnly": { "type": "boolean", "description": "Open in read-only observation mode" },
                "scaleMode": { "type": "string", "enum": ["fit", "actual", "remote-resize"], "description": "Viewport scaling mode" }
            },
            "required": ["host"]
        })),
        tool_def("vnc_disconnect", "Disconnect an active VNC remote desktop session (keeps the tab open so it can be reconnected, or use close_session to remove it).", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "VNC session ID" }
            },
            "required": ["sessionId"]
        })),
        tool_def("vnc_status", "Get connection state, desktop name, security protocol, and pixel dimensions of a VNC session.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "VNC session ID (defaults to active VNC session)" }
            }
        })),
        tool_def("vnc_screenshot", "Capture a PNG screenshot of a connected VNC remote desktop session directly from its framebuffer.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "VNC session ID (defaults to active VNC session)" },
                "maxWidth": { "type": "number", "description": "Maximum image width in pixels (default 1440)" }
            }
        })),
        tool_def("vnc_click", "Click at remote desktop pixel coordinates (x, y) in a connected VNC session.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "VNC session ID (defaults to active VNC session)" },
                "x": { "type": "number", "description": "Horizontal pixel coordinate in remote framebuffer coordinates" },
                "y": { "type": "number", "description": "Vertical pixel coordinate in remote framebuffer coordinates" },
                "button": { "type": "string", "enum": ["left", "right", "middle"], "description": "Mouse button (default: left)" },
                "doubleClick": { "type": "boolean", "description": "Perform a double click" }
            },
            "required": ["x", "y"]
        })),
        tool_def("vnc_move", "Move the remote mouse cursor to pixel coordinates (x, y) in a connected VNC session.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "VNC session ID (defaults to active VNC session)" },
                "x": { "type": "number", "description": "Horizontal pixel coordinate" },
                "y": { "type": "number", "description": "Vertical pixel coordinate" }
            },
            "required": ["x", "y"]
        })),
        tool_def("vnc_scroll", "Scroll at pixel coordinates (x, y) in a connected VNC session.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "VNC session ID (defaults to active VNC session)" },
                "x": { "type": "number", "description": "Horizontal pixel coordinate" },
                "y": { "type": "number", "description": "Vertical pixel coordinate" },
                "deltaX": { "type": "number", "description": "Horizontal scroll delta" },
                "deltaY": { "type": "number", "description": "Vertical scroll delta (positive scrolls down)" }
            },
            "required": ["x", "y"]
        })),
        tool_def("vnc_type", "Type text into a connected VNC remote desktop session.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "VNC session ID (defaults to active VNC session)" },
                "text": { "type": "string", "description": "Text to type" }
            },
            "required": ["text"]
        })),
        tool_def("vnc_key", "Send a keyboard key event (press, down, or up) with optional modifiers to a connected VNC session.", json!({
            "type": "object",
            "properties": {
                "sessionId": { "type": "string", "description": "VNC session ID (defaults to active VNC session)" },
                "key": { "type": "string", "description": "Key name (e.g. Enter, Escape, Tab, ArrowDown, F5, a) or single character" },
                "action": { "type": "string", "enum": ["press", "down", "up"], "description": "Key action (default: press)" },
                "modifiers": { "type": "array", "items": { "type": "string" }, "description": "Optional modifiers (e.g. [\"Control\", \"Shift\"] or [\"Meta\"])" }
            },
            "required": ["key"]
        })),
    ]
}

fn tool_def(name: &str, description: &str, input_schema: Value) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": input_schema
    })
}

// ── Tool name → API method mapping ──

fn tool_to_method(name: &str) -> Option<&'static str> {
    match name {
        "list_sessions" => Some("sessions.list"),
        "get_session" => Some("sessions.get"),
        "create_session" => Some("sessions.create"),
        "close_session" => Some("sessions.close"),
        "rename_session" => Some("sessions.rename"),
        "write_to_session" => Some("sessions.write"),
        "send_command" => None, // handled as special case in call_tool
        "activate_session" => Some("sessions.activate"),
        "list_projects" => Some("projects.list"),
        "get_project" => Some("projects.get"),
        "create_project" => Some("projects.create"),
        "update_project" => Some("projects.update"),
        "delete_project" => Some("projects.delete"),
        "activate_project" => Some("projects.activate"),
        "reorder_projects" => Some("projects.reorder"),
        "ssh_connect" => Some("ssh.connect"),
        "ssh_list_hosts" => Some("ssh.list_hosts"),
        "vnc_connect" => Some("vnc.connect"),
        "vnc_disconnect" => Some("vnc.disconnect"),
        "vnc_status" => Some("vnc.status"),
        "vnc_screenshot" => Some("vnc.screenshot"),
        "vnc_click" => Some("vnc.click"),
        "vnc_move" => Some("vnc.move"),
        "vnc_scroll" => Some("vnc.scroll"),
        "vnc_type" => Some("vnc.type"),
        "vnc_key" => Some("vnc.key"),
        "list_files" => Some("files.list"),
        "read_file" => Some("files.read"),
        "write_file" => Some("files.write"),
        "ssh_files_list" => Some("ssh_files.list"),
        "ssh_files_read" => Some("ssh_files.read"),
        "ssh_files_write" => Some("ssh_files.write"),
        "list_file_viewer_tabs" => Some("file_viewer.tabs.list"),
        "open_file_viewer_tab" => Some("file_viewer.tabs.open"),
        "focus_file_viewer_tab" => Some("file_viewer.tabs.focus"),
        "close_file_viewer_tab" => Some("file_viewer.tabs.close"),
        "browser_navigate" => Some("browser.navigate"),
        "browser_action" => Some("browser.action"),
        "browser_snapshot" => Some("browser.snapshot"),
        "file_viewer_snapshot" => Some("file_viewer.snapshot"),
        "render_model_sheet" => Some("model.render_sheet"),
        "capture_screenshot" => Some("capture.screenshot"),
        "list_prompts" => Some("prompts.list"),
        "send_prompt" => Some("prompts.send"),
        "get_app_info" => Some("app.info"),
        "get_ui_state" => Some("ui.state"),
        "get_theme" => Some("ui.get_theme"),
        "set_theme" => Some("ui.set_theme"),
        "wait_for_command_complete" => None, // handled as special case in call_tool
        "get_command_history" => Some("shell.command_history"),
        "get_last_command_result" => Some("shell.last_result"),
        "read_screen" => Some("shell.read_screen"),
        "read_scrollback" => Some("shell.read_scrollback"),
        "get_session_status" => Some("shell.get_status"),
        "send_signal" => None,     // handled as special case in call_tool
        "wait_for_idle" => None,   // handled as special case in call_tool
        _ => None,
    }
}

// ── Map tool args to API params ──

/// Unescape common terminal escape sequences that arrive as literal
/// backslash-letter pairs from MCP tool callers (e.g. `\r` → CR, `\n` → LF).
fn unescape_terminal_sequences(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('r') => out.push('\r'),
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('\\') => out.push('\\'),
                Some('x') => {
                    // Handle \x1b style hex escapes (e.g. for ESC)
                    let h: String = chars.by_ref().take(2).collect();
                    if let Ok(byte) = u8::from_str_radix(&h, 16) {
                        out.push(byte as char);
                    } else {
                        out.push('\\');
                        out.push('x');
                        out.push_str(&h);
                    }
                }
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn map_params(name: &str, args: &Value) -> Value {
    match name {
        "list_sessions" => json!({ "projectId": args.get("projectId") }),
        "get_session" => json!({ "id": args.get("sessionId") }),
        "create_session" => {
            let mut p = json!({ "projectId": args.get("projectId") });
            if let Some(v) = args.get("name") { p["name"] = v.clone(); }
            if let Some(v) = args.get("command") { p["command"] = v.clone(); }
            if let Some(v) = args.get("cwd") { p["cwd"] = v.clone(); }
            p
        },
        "close_session" => json!({ "id": args.get("sessionId") }),
        "rename_session" => json!({ "id": args.get("sessionId"), "name": args.get("name") }),
        "write_to_session" => json!({
            "id": args.get("sessionId"),
            "data": args.get("data").and_then(Value::as_str).map(unescape_terminal_sequences),
        }),
        "send_command" => json!({}), // handled as special case in call_tool
        "activate_session" => json!({ "id": args.get("sessionId") }),
        "list_projects" => json!({}),
        "get_project" => json!({ "id": args.get("projectId") }),
        "create_project" => {
            let mut p = json!({ "title": args.get("title") });
            if let Some(v) = args.get("basePath") { p["basePath"] = v.clone(); }
            if let Some(v) = args.get("sshTarget") { p["sshTarget"] = v.clone(); }
            if let Some(v) = args.get("sshRemotePath") { p["sshRemotePath"] = v.clone(); }
            if let Some(v) = args.get("previewUrl") { p["previewUrl"] = v.clone(); }
            p
        },
        "update_project" => {
            let mut p = json!({ "id": args.get("projectId") });
            if let Some(v) = args.get("title") { p["title"] = v.clone(); }
            if let Some(v) = args.get("basePath") { p["basePath"] = v.clone(); }
            if let Some(v) = args.get("sshTarget") { p["sshTarget"] = v.clone(); }
            if let Some(v) = args.get("sshRemotePath") { p["sshRemotePath"] = v.clone(); }
            if let Some(v) = args.get("previewUrl") { p["previewUrl"] = v.clone(); }
            p
        },
        "delete_project" => json!({ "id": args.get("projectId") }),
        "activate_project" => json!({ "id": args.get("projectId") }),
        "reorder_projects" => json!({ "ids": args.get("projectIds") }),
        "ssh_connect" => {
            let mut p = json!({ "projectId": args.get("projectId"), "target": args.get("target") });
            if let Some(v) = args.get("remoteDir") { p["remoteDir"] = v.clone(); }
            if let Some(v) = args.get("name") { p["name"] = v.clone(); }
            p
        },
        "ssh_list_hosts" => json!({}),
        "list_files" => json!({ "root": args.get("root"), "path": args.get("path") }),
        "read_file" => json!({ "root": args.get("root"), "path": args.get("path") }),
        "write_file" => json!({ "root": args.get("root"), "path": args.get("path"), "content": args.get("content") }),
        "ssh_files_list" => json!({ "host": args.get("host"), "root": args.get("root"), "path": args.get("path") }),
        "ssh_files_read" => json!({ "host": args.get("host"), "root": args.get("root"), "path": args.get("path") }),
        "ssh_files_write" => json!({ "host": args.get("host"), "root": args.get("root"), "path": args.get("path"), "content": args.get("content") }),
        "list_file_viewer_tabs" => json!({}),
        "open_file_viewer_tab" => {
            let mut p = json!({ "kind": args.get("kind") });
            if let Some(v) = args.get("path") { p["path"] = v.clone(); }
            if let Some(v) = args.get("url") { p["url"] = v.clone(); }
            if let Some(v) = args.get("title") { p["title"] = v.clone(); }
            if let Some(v) = args.get("mode") { p["mode"] = v.clone(); }
            p
        },
        "focus_file_viewer_tab" => json!({ "tabId": args.get("tabId") }),
        "close_file_viewer_tab" => {
            let mut p = json!({ "tabId": args.get("tabId") });
            if let Some(v) = args.get("force") { p["force"] = v.clone(); }
            p
        },
        "browser_navigate" => {
            let mut p = json!({ "url": args.get("url") });
            if let Some(v) = args.get("tabId") { p["tabId"] = v.clone(); }
            if let Some(v) = args.get("activate") { p["activate"] = v.clone(); }
            p
        },
        "browser_action" => {
            let mut p = json!({ "action": args.get("action") });
            if let Some(v) = args.get("tabId") { p["tabId"] = v.clone(); }
            p
        },
        "browser_snapshot" => {
            let mut p = json!({});
            if let Some(v) = args.get("tabId") { p["tabId"] = v.clone(); }
            p
        },
        "file_viewer_snapshot" => {
            let mut p = json!({});
            if let Some(v) = args.get("tabId") { p["tabId"] = v.clone(); }
            if let Some(v) = args.get("path") { p["path"] = v.clone(); }
            if let Some(v) = args.get("maxContentLength") { p["maxContentLength"] = v.clone(); }
            p
        },
        "render_model_sheet" => {
            let mut params = json!({});
            for key in ["path", "tabId", "layout", "size", "shading", "upAxis", "sourceUnit", "skeleton", "clip", "time"] {
                if let Some(value) = args.get(key) { params[key] = value.clone(); }
            }
            params
        },
        "capture_screenshot" => {
            let mut p = json!({});
            if let Some(v) = args.get("target") { p["target"] = v.clone(); }
            if let Some(v) = args.get("tabId") { p["tabId"] = v.clone(); }
            if let Some(v) = args.get("path") { p["path"] = v.clone(); }
            if let Some(v) = args.get("maxWidth") { p["maxWidth"] = v.clone(); }
            if let Some(v) = args.get("maxHeight") { p["maxHeight"] = v.clone(); }
            p
        },
        "list_prompts" => json!({}),
        "send_prompt" => {
            let mut p = json!({ "sessionId": args.get("sessionId") });
            if let Some(v) = args.get("promptId") { p["promptId"] = v.clone(); }
            if let Some(v) = args.get("content") { p["content"] = v.clone(); }
            if let Some(v) = args.get("mode") { p["mode"] = v.clone(); }
            p
        },
        "get_app_info" => json!({}),
        "get_ui_state" => json!({}),
        "get_theme" => json!({}),
        "set_theme" => json!({ "theme": args.get("theme") }),
        "wait_for_command_complete" => json!({}), // handled as special case
        "get_command_history" => {
            let mut p = json!({ "sessionId": args.get("sessionId") });
            if let Some(v) = args.get("limit") { p["limit"] = v.clone(); }
            p
        },
        "get_last_command_result" => json!({ "sessionId": args.get("sessionId") }),
        "read_screen" => json!({ "sessionId": args.get("sessionId") }),
        "read_scrollback" => {
            let mut p = json!({ "sessionId": args.get("sessionId") });
            if let Some(v) = args.get("lines") { p["lines"] = v.clone(); }
            if let Some(v) = args.get("offset") { p["offset"] = v.clone(); }
            p
        },
        "get_session_status" => json!({ "sessionId": args.get("sessionId") }),
        "send_signal" => json!({}),     // handled as special case
        "wait_for_idle" => json!({}),   // handled as special case
        _ => args.clone(),
    }
}

// ── Tool call dispatch ──

pub async fn call_tool(
    ctx: &Arc<HandlerContext>,
    shell: &ShellInbox,
    name: &str,
    args: Value,
) -> Result<Value, String> {
    // Special tools that don't go through api_handlers::dispatch
    match name {
        "read_session_output" => {
            let session_id = args.get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or("Missing required parameter: sessionId")?;
            let raw = args.get("raw").and_then(|v| v.as_bool()).unwrap_or(false);
            let text = ctx.event_bus.output().read(session_id, raw);
            return Ok(mcp_text_result(&text));
        }
        "wait_for_output" => {
            let session_id = args.get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or("Missing required parameter: sessionId")?;
            let timeout_ms = args.get("timeout")
                .and_then(|v| v.as_u64())
                .unwrap_or(5000);
            let deadline = compute_wait_deadline(timeout_ms);

            let text = ctx.event_bus.output().wait(session_id, deadline).await;
            return Ok(mcp_text_result(&text));
        }
        "send_command" => {
            // Special handling: write command text first, then \r separately after a delay.
            // TUI apps (e.g. Claude Code, Codex) in raw mode need the Enter keystroke
            // as a separate write event — otherwise they treat \r within the batch as a
            // newline in their input buffer rather than a submit action.
            let session_id = args.get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or("Missing required parameter: sessionId")?;
            let command = args.get("command")
                .and_then(|v| v.as_str())
                .ok_or("Missing required parameter: command")?;

            // Reserve both writes in the same PTY queue, including the
            // delay. Other MCP clients and keyboard input must not split them.
            api_handlers::send_command(&ctx.app_handle, session_id, command).await?;
            return Ok(mcp_text_result("Command sent"));
        }
        "wait_for_command_complete" => {
            let session_id = args.get("sessionId")
                .and_then(Value::as_str)
                .ok_or("Missing required parameter: sessionId")?;
            let timeout_ms = args.get("timeout").and_then(Value::as_u64).unwrap_or(30000);
            if let Some(data) = shell.completion(session_id, compute_wait_deadline(timeout_ms)).await {
                return Ok(mcp_text_result(&completion_text(&data)));
            }
            return Ok(mcp_text_result("Timeout: no command completed within the deadline"));
        }
        "send_signal" => {
            let session_id = args.get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or("Missing required parameter: sessionId")?;
            let signal = args.get("signal")
                .and_then(|v| v.as_str())
                .ok_or("Missing required parameter: signal")?;
            let ctrl_char = match signal {
                "SIGINT"  => "\x03",
                "EOF"     => "\x04",
                "SIGTSTP" => "\x1a",
                "SIGQUIT" => "\x1c",
                _ => return Err(format!("Unknown signal: {signal}. Must be one of: SIGINT, EOF, SIGTSTP, SIGQUIT")),
            };
            let params = json!({ "id": session_id, "data": ctrl_char });
            api_handlers::dispatch(ctx, "sessions.write", params).await
                .map_err(|e| e.message)?;
            return Ok(mcp_text_result(&format!("Signal {signal} sent")));
        }
        "wait_for_idle" => {
            let session_id = args.get("sessionId")
                .and_then(Value::as_str)
                .ok_or("Missing required parameter: sessionId")?;
            let timeout_ms = args.get("timeout").and_then(Value::as_u64).unwrap_or(30000);
            if let Some(ts) = shell.wait_for_idle(session_id, compute_wait_deadline(timeout_ms)).await {
                return Ok(mcp_text_result(&json!({
                    "status": "idle",
                    "sessionId": session_id,
                    "timestamp": ts
                }).to_string()));
            }
            return Ok(mcp_text_result(&json!({
                "status": "timeout",
                "sessionId": session_id,
                "message": "No prompt detected within the timeout period"
            }).to_string()));
        }
        _ => {}
    }

    // Standard tools: dispatch through api_handlers
    let method = tool_to_method(name)
        .ok_or_else(|| format!("Unknown tool: {name}"))?;
    let params = map_params(name, &args);

    match api_handlers::dispatch(ctx, method, params).await {
        Ok(result) if matches!(name, "capture_screenshot" | "vnc_screenshot" | "render_model_sheet") => {
            mcp_screenshot_result(result)
        }
        Ok(result) => Ok(mcp_text_result(&serde_json::to_string_pretty(&result).unwrap_or_default())),
        Err(err) if name == "capture_screenshot" => Ok(mcp_capture_failure_result(&err.message)),
        Err(err) => Err(err.message),
    }
}

fn mcp_text_result(text: &str) -> Value {
    json!({
        "content": [{ "type": "text", "text": text }]
    })
}

fn mcp_screenshot_result(mut metadata: Value) -> Result<Value, String> {
    // Move the potentially multi-megabyte PNG into its image block without
    // duplicating it while separating the small text metadata.
    let data = metadata
        .as_object_mut()
        .and_then(|map| map.remove("data"))
        .filter(Value::is_string)
        .ok_or_else(|| "Capture response did not include PNG data".to_string())?;
    let mime_type = metadata
        .get("mimeType")
        .and_then(|v| v.as_str())
        .unwrap_or("image/png");

    let text = serde_json::to_string_pretty(&metadata).unwrap_or_else(|_| "{}".to_string());

    let mut result = json!({
        "content": [
            { "type": "text", "text": text },
            { "type": "image", "mimeType": mime_type }
        ]
    });
    result["content"][1]["data"] = data;
    Ok(result)
}

fn mcp_capture_failure_result(message: &str) -> Value {
    let error_code = if message.starts_with("CAPTURE_SCREENSHOT_FAILED:") {
        "CAPTURE_SCREENSHOT_FAILED"
    } else if message.starts_with("BROWSER_SNAPSHOT_FAILED:") {
        "BROWSER_SNAPSHOT_FAILED"
    } else if message.contains("not found") {
        "CAPTURE_TARGET_NOT_FOUND"
    } else {
        "CAPTURE_FAILED"
    };

    let recovery = if message.contains("list_file_viewer_tabs") || message.contains("tabId") {
        "Call list_file_viewer_tabs, choose an open tabId, wait for loading to finish, then call capture_screenshot again."
    } else if message.contains("loading") || message.contains("render") {
        "Wait for the file viewer or browser to finish loading/rendering, then retry capture_screenshot."
    } else {
        "Retry capture_screenshot after the file viewer is idle. If the target was closed, open or focus a current tab first."
    };

    mcp_text_result(
        &serde_json::to_string_pretty(&json!({
            "status": "failed",
            "tool": "capture_screenshot",
            "errorCode": error_code,
            "message": message,
            "recovery": recovery
        }))
        .unwrap_or_default(),
    )
}

const MAX_MCP_WAIT_TIMEOUT_MS: u64 = 600_000;

fn compute_wait_deadline(timeout_ms: u64) -> std::time::Instant {
    let clamped_ms = timeout_ms.min(MAX_MCP_WAIT_TIMEOUT_MS);
    let now = std::time::Instant::now();
    now.checked_add(std::time::Duration::from_millis(clamped_ms))
        .unwrap_or(now)
}

#[cfg(test)]
mod tests {
    use super::{compute_wait_deadline, MAX_MCP_WAIT_TIMEOUT_MS};
    use std::sync::Arc;
    use std::time::{Duration, Instant};
    use tokio::sync::Notify;

    #[test]
    fn model_sheet_is_a_read_only_image_tool() {
        use crate::api_types::{is_bridge_method, method_catalog, rate_category, RateCategory};
        use serde_json::{json, Value};
        let name = "render_model_sheet";
        let method = super::tool_to_method(name).unwrap();
        assert_eq!(method, "model.render_sheet");
        assert!(is_bridge_method(method));
        assert!(matches!(rate_category(method), RateCategory::Read));
        assert!(method_catalog().iter().any(|m| m.name == method && m.bridge));
        let definitions = super::tool_list();
        let tool = definitions.iter().find(|t| t["name"] == name).unwrap();
        let options = json!({
            "path": "model.glb", "clip": 0, "time": 0.25, "shading": "wireframe",
            "layout": "orthographic", "size": 768, "upAxis": "Y", "skeleton": true, "sourceUnit": "cm"
        });
        for key in options.as_object().unwrap().keys() {
            assert!(tool["inputSchema"]["properties"][key].is_object());
        }
        let mut args = options.clone();
        args["root"] = json!("/");
        args["target"] = json!("elsewhere");
        assert_eq!(super::map_params(name, &args), options);

        let result = super::mcp_screenshot_result(json!({
            "data": "iVBORw==", "mimeType": "image/png", "model": {"budget":{"triangles":12}},
            "views":["Front", "Back", "Left", "Iso"]
        })).unwrap();
        let blocks = &result["content"];
        assert_eq!(blocks[1], json!({"type":"image","mimeType":"image/png","data":"iVBORw=="}));
        let meta: Value = serde_json::from_str(blocks[0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(meta["model"]["budget"]["triangles"], 12);
        assert_eq!(meta["views"][3], "Iso");
        assert!(meta.get("data").is_none());
        assert!(super::mcp_screenshot_result(json!({"data": false})).is_err());
    }

    #[tokio::test]
    async fn command_results_are_bounded_ordered_and_wait_for_their_own_session() {
        let inbox = super::ShellInbox::default();
        let now = Instant::now();
        for n in 0..55 {
            inbox.finish("busy", Arc::new(serde_json::json!({"output": n})));
        }
        let sample = Arc::new(serde_json::json!({
            "sessionId":"quiet", "command":"printf", "output":"🌻", "exitCode":0, "timestamp":77
        }));
        inbox.finish("quiet", sample.clone());
        let item = inbox.completion("quiet", now).await.unwrap();
        assert!(Arc::ptr_eq(&item, &sample));
        let wire: serde_json::Value = serde_json::from_str(&super::completion_text(&item)).unwrap();
        assert_eq!(
            wire,
            serde_json::json!({
                "command":"printf", "output":"🌻", "exitCode":0, "durationMs":null
            })
        );
        assert!(inbox.completion("quiet", now).await.is_none());
        for n in 5..55 {
            assert_eq!(inbox.completion("busy", now).await.unwrap()["output"], n);
        }
        assert!(!inbox.completions.contains("busy"));
    }

    #[tokio::test]
    async fn idle_waiters_only_consume_fresh_prompts_and_release_registrations() {
        let inbox = Arc::new(super::ShellInbox::default());
        inbox.prompt("s", 1);
        let count = || inbox.idle.lock().unwrap().get("s").map_or(0, |w| w.len());
        let waiter = || {
            let inbox = inbox.clone();
            tokio::spawn(async move { inbox.wait_for_idle("s", compute_wait_deadline(3000)).await })
        };
        let await_count = |n| {
            tokio::time::timeout(Duration::from_secs(1), async move {
                while count() != n {
                    tokio::task::yield_now().await;
                }
            })
        };
        let first = waiter();
        await_count(1).await.unwrap();
        let cancelled = waiter();
        await_count(2).await.unwrap();
        let second = waiter();
        await_count(3).await.unwrap();
        cancelled.abort();
        assert!(cancelled.await.unwrap_err().is_cancelled());
        assert_eq!(count(), 2);
        inbox.prompt("other", 2);
        inbox.prompt("s", 3);
        inbox.prompt("s", 4);
        assert_eq!(first.await.unwrap(), Some(3));
        assert_eq!(second.await.unwrap(), Some(4));
        assert_eq!(inbox.wait_for_idle("s", Instant::now()).await, None);
        assert!(inbox.idle.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn output_waiters_are_session_local_atomic_and_removed_on_every_exit() {
        let store = Arc::new(super::OutputBuffers::default());
        let readers = || {
            store
                .shard("id")
                .lock()
                .unwrap()
                .waiters
                .get("id")
                .map_or(0, |w| w.1)
        };
        let wait_for_readers = |count| {
            tokio::time::timeout(Duration::from_secs(1), async move {
                while readers() != count {
                    tokio::task::yield_now().await;
                }
            })
        };
        let waiter = || {
            let store = store.clone();
            tokio::spawn(async move { store.wait("id", compute_wait_deadline(3000)).await })
        };
        let first = waiter();
        let second = waiter();
        let cancelled = waiter();
        wait_for_readers(3).await.unwrap();
        cancelled.abort();
        assert!(cancelled.await.unwrap_err().is_cancelled());
        assert_eq!(readers(), 2);

        store.append("other", Arc::new("isolated".into()));
        store.append("id", Arc::new("\x1b[34mone\x1b[m".into()));
        wait_for_readers(1).await.unwrap();
        store.append("id", Arc::new("two".into()));
        let mut replies = [first.await.unwrap(), second.await.unwrap()];
        replies.sort();
        assert_eq!(replies, ["one", "two"]);
        assert_eq!(readers(), 0);
        assert_eq!(store.wait("id", Instant::now()).await, "");
        assert_eq!(readers(), 0);
        assert_eq!(store.wait("other", Instant::now()).await, "isolated");
        assert_eq!(store.read("other", true), "");
    }

    #[test]
    fn mcp_history_packs_short_echoes_without_changing_shared_data() {
        let mut buffer = super::OutputBuffer::default();
        let echo = Arc::new("x".to_string());
        for _ in 0..super::MAX_BUFFER_BYTES + 300 {
            buffer.append(echo.clone());
        }
        assert_eq!(echo.as_str(), "x");
        assert!(buffer.chunks.len() <= super::MAX_BUFFER_BYTES / 4096 + 1);
        buffer.append(Arc::new("🚀".into()));
        let text = buffer.into_text(true);
        let (_, text) = text.split_once('\n').unwrap();
        assert_eq!(
            text,
            format!("{}🚀", "x".repeat(super::MAX_BUFFER_BYTES - 4))
        );
    }

    #[test]
    fn mcp_history_retains_utf8_tail_across_packet_boundaries() {
        let mut buffer = super::OutputBuffer::default();
        buffer.append(Arc::new("x".into()));
        buffer.append(Arc::new(format!(
            "🚀{}",
            "a".repeat(super::MAX_BUFFER_BYTES - 2)
        )));
        assert_eq!(buffer.first_byte, 4);
        assert_eq!(buffer.total_bytes, super::MAX_BUFFER_BYTES - 2);
        buffer.append(Arc::new("xyz".into()));
        assert_eq!(buffer.total_bytes, super::MAX_BUFFER_BYTES);
        let data = buffer.into_text(true);
        let (notice, text) = data.split_once('\n').unwrap();
        assert!(notice.contains("overflowed"));
        assert_eq!(text.len(), super::MAX_BUFFER_BYTES);
        assert!(text.ends_with("aaaaxyz"));
    }

    #[test]
    fn raw_mcp_terminal_tool_preserves_control_key_shorthand() {
        let params = super::map_params("write_to_session", &serde_json::json!({
            "sessionId": "s1", "data": r"echo α\r\t\x1b"
        }));
        assert_eq!(params["data"], "echo α\r\t\x1b");
        assert_eq!(params["id"], "s1");
    }

    #[test]
    fn compute_wait_deadline_clamps_huge_timeout_without_panicking() {
        let before = Instant::now();
        let deadline = compute_wait_deadline(u64::MAX);
        let delta = deadline.saturating_duration_since(before);
        assert!(delta <= Duration::from_millis(MAX_MCP_WAIT_TIMEOUT_MS + 1000));
        assert!(delta >= Duration::from_millis(MAX_MCP_WAIT_TIMEOUT_MS.saturating_sub(1000)));
    }

    #[tokio::test]
    async fn enabled_notified_does_not_miss_notify_waiters_before_await() {
        let notify = Arc::new(Notify::new());
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        // Simulate producer notifying between checking buffer and awaiting `notified`.
        notify.notify_waiters();

        let res = tokio::time::timeout(Duration::from_millis(200), notified).await;
        assert!(res.is_ok(), "enabled waiter must receive notify_waiters()");
    }
}
