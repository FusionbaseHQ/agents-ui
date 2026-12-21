use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Write;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use tauri::{Emitter, Manager};
mod stream;
use stream::{Message, Record};
use tokio::process::Command;
use std::sync::Mutex;

const DEFAULT_CODEX_MODEL: &str = "gpt-6.2-sol";
const MCP_CONFIG_FILE_NAME: &str = "mcp-config.json";
static NEXT_MCP_CONFIG_STAGE: AtomicU64 = AtomicU64::new(1);

fn validated_shell_path(shell: &str) -> Option<String> {
    let path = std::path::Path::new(shell);
    if !path.is_absolute() {
        return None;
    }
    #[cfg(target_family = "unix")]
    let executable = {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    };
    #[cfg(not(target_family = "unix"))]
    let executable = path.is_file();
    executable.then(|| shell.to_string())
}

/// Get the user's default login shell, same logic as pty.rs.
fn default_user_shell() -> String {
    if let Ok(shell) = std::env::var("SHELL") {
        if let Some(shell) = validated_shell_path(&shell) {
            return shell;
        }
    }
    #[cfg(target_os = "macos")]
    {
        "/bin/zsh".to_string()
    }
    #[cfg(not(target_os = "macos"))]
    {
        if std::path::Path::new("/bin/bash").is_file() {
            return "/bin/bash".to_string();
        }
        "/bin/sh".to_string()
    }
}

/// Shell-escape a single argument for use inside a shell -c string.
fn shell_escape(s: &str) -> String {
    if s.is_empty() {
        return "''".to_string();
    }
    // If the string is safe, return as-is
    if s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'/' || b == b'.' || b == b':' || b == b'=' || b == b',') {
        return s.to_string();
    }
    // Wrap in single quotes, escaping embedded single quotes
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn append_shell_escaped_args(parts: &mut Vec<String>, args: Vec<String>) {
    parts.extend(args.into_iter().map(|argument| shell_escape(&argument)));
}

fn path_to_utf8<'a>(path: &'a std::path::Path, context: &str) -> Result<&'a str, String> {
    path.to_str()
        .ok_or_else(|| format!("{context} is not valid UTF-8"))
}

enum AgentRun {
    Preparing,
    Running {
        child: tokio::process::Child,
        waiter: Option<std::task::Waker>,
    },
    Cancelled,
}

#[derive(Default, Clone)]
pub struct AgentState {
    runs: Arc<Mutex<HashMap<String, AgentRun>>>,
}

// Reserve the ID before any asynchronous work. Keep it reserved until the
// waiter finishes so a late completion cannot belong to another child.
struct RunReservation {
    state: AgentState,
    id: String,
}

impl AgentState {
    fn reserve(&self, id: &str) -> Result<RunReservation, String> {
        let mut runs = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        if runs.contains_key(id) {
            return Err("Agent run ID is already in use".into());
        }
        runs.insert(id.to_owned(), AgentRun::Preparing);
        Ok(RunReservation { state: self.clone(), id: id.to_owned() })
    }

    fn cancel(&self, id: &str) -> Option<tokio::process::Child> {
        let mut runs = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        let run = runs.get_mut(id)?;
        let previous = std::mem::replace(run, AgentRun::Cancelled);
        drop(runs);
        match previous {
            AgentRun::Running { child, waiter } => {
                if let Some(waiter) = waiter {
                    waiter.wake();
                }
                Some(child)
            }
            _ => None,
        }
    }
}

impl RunReservation {
    fn spawn(
        &self,
        command: &mut Command,
    ) -> Result<(tokio::process::ChildStdout, tokio::process::ChildStderr), String> {
        let mut runs = self.state.runs.lock().unwrap_or_else(|e| e.into_inner());
        // Check and publish the handle atomically with respect to Stop and quit.
        let Some(run @ AgentRun::Preparing) = runs.get_mut(&self.id) else {
            return Err("Agent start cancelled".into());
        };
        let mut child = command.spawn().map_err(|e| format!("Failed to spawn agent: {e}"))?;
        let stdout = child.stdout.take().ok_or("no stdout")?;
        let stderr = child.stderr.take().ok_or("no stderr")?;
        *run = AgentRun::Running { child, waiter: None };
        Ok((stdout, stderr))
    }

    async fn wait(&self) -> Option<i32> {
        use std::future::{poll_fn, Future};
        use std::task::Poll;
        // Child::wait is cancel safe. Poll it under the same short lock
        // as Stop so shutdown can still claim the actual child handle,
        // without ever holding a lock across await or caching a stale PID.
        poll_fn(|cx| {
            let mut runs = self.state.runs.lock().unwrap_or_else(|e| e.into_inner());
            let Some(AgentRun::Running { child, waiter }) = runs.get_mut(&self.id) else {
                return Poll::Ready(None);
            };
            let status = std::pin::pin!(child.wait()).poll(cx);
            match status {
                Poll::Pending => {
                    *waiter = Some(cx.waker().clone());
                    Poll::Pending
                }
                Poll::Ready(status) => {
                    *waiter = None;
                    Poll::Ready(status.ok().and_then(|s| s.code()))
                }
            }
        }).await
    }
}

impl Drop for RunReservation {
    fn drop(&mut self) {
        self.state.runs.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.id);
    }
}

#[cfg(unix)]
fn kill_process_group(pid: u32) {
    if pid > 0 && pid <= i32::MAX as u32 {
        // SAFETY: sending SIGKILL to a process group we spawned in its own PGID.
        unsafe {
            let _ = libc::kill(-(pid as i32), libc::SIGKILL);
        }
    }
}

#[cfg(not(unix))]
fn kill_process_group(_pid: u32) {}

/// Synchronously terminate all running agent process groups on app exit.
pub fn shutdown_all(state: &AgentState) {
    let runs: Vec<_> = state.runs.lock().unwrap_or_else(|e| e.into_inner())
        .values_mut()
        .map(|run| std::mem::replace(run, AgentRun::Cancelled))
        .collect();
    for run in runs {
        if let AgentRun::Running { child, waiter } = run {
            if let Some(pid) = child.id() {
                kill_process_group(pid);
            }
            if let Some(waiter) = waiter {
                waiter.wake();
            }
        }
    }
}

async fn drain_agent_output(
    stdout: tokio::task::JoinHandle<()>,
    stderr: tokio::task::JoinHandle<()>,
) -> Result<(), tokio::task::JoinError> {
    async fn finish(mut reader: tokio::task::JoinHandle<()>) -> Result<(), tokio::task::JoinError> {
        match tokio::time::timeout(std::time::Duration::from_secs(1), &mut reader).await {
            Ok(result) => result,
            Err(_) => {
                // A descendant can inherit the pipe after the agent exits.
                // Await cancellation so Pipe::drop flushes its last line
                // before Done. A reader failure must still reach the UI.
                reader.abort();
                match reader.await {
                    Err(e) if e.is_cancelled() => Ok(()),
                    result => result,
                }
            }
        }
    }

    // Both pipes have the same grace period. Always join both, even if
    // one failed, so no task can publish output after completion.
    let (out, err) = tokio::join!(finish(stdout), finish(stderr));
    out.and(err)
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLaunchSettings {
    pub provider: Option<String>,
    pub allowed_tools: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
}

impl Default for AgentLaunchSettings {
    fn default() -> Self {
        Self {
            provider: Some("claude-code".to_string()),
            allowed_tools: None,
            model: None,
            effort: None,
        }
    }
}

#[cfg(target_family = "unix")]
fn effective_user_id() -> u32 {
    // SAFETY: geteuid has no preconditions and does not dereference pointers.
    unsafe { libc::geteuid() }
}

#[cfg(target_family = "unix")]
fn ensure_private_agents_ui_directory_for_uid(
    dir: &std::path::Path,
    expected_uid: u32,
) -> Result<(), String> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};

    let mut builder = std::fs::DirBuilder::new();
    builder.mode(0o700);
    match builder.create(dir) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(format!("create agent data directory failed: {error}")),
    }

    let metadata = std::fs::symlink_metadata(dir)
        .map_err(|error| format!("inspect agent data directory failed: {error}"))?;
    if metadata.file_type().is_symlink() {
        return Err("agent data directory must not be a symbolic link".to_string());
    }
    if !metadata.is_dir() {
        return Err("agent data path is not a directory".to_string());
    }
    if metadata.uid() != expected_uid {
        return Err("agent data directory is not owned by the effective user".to_string());
    }
    if metadata.permissions().mode() & 0o777 != 0o700 {
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("restrict agent data directory failed: {error}"))?;
    }

    let metadata = std::fs::symlink_metadata(dir)
        .map_err(|error| format!("verify agent data directory failed: {error}"))?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("agent data directory changed while it was being secured".to_string());
    }
    if metadata.uid() != expected_uid {
        return Err("agent data directory owner changed while it was being secured".to_string());
    }
    if metadata.permissions().mode() & 0o777 != 0o700 {
        return Err("agent data directory permissions are not 0700".to_string());
    }
    Ok(())
}

#[cfg(target_family = "unix")]
fn ensure_private_agents_ui_directory(dir: &std::path::Path) -> Result<(), String> {
    ensure_private_agents_ui_directory_for_uid(dir, effective_user_id())
}

#[cfg(not(target_family = "unix"))]
fn ensure_private_agents_ui_directory(dir: &std::path::Path) -> Result<(), String> {
    match std::fs::create_dir(dir) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(format!("create agent data directory failed: {error}")),
    }
    let metadata = std::fs::symlink_metadata(dir)
        .map_err(|error| format!("inspect agent data directory failed: {error}"))?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("agent data path is not a real directory".to_string());
    }
    Ok(())
}

struct McpConfigStage {
    path: std::path::PathBuf,
    armed: bool,
}

impl McpConfigStage {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for McpConfigStage {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

fn mcp_config_stage_path(dir: &std::path::Path, id: u64) -> std::path::PathBuf {
    dir.join(format!(
        ".mcp-config.json.stage-{}-{id:x}",
        std::process::id()
    ))
}

fn create_mcp_config_stage_with_ids(
    dir: &std::path::Path,
    mut next_id: impl FnMut() -> u64,
) -> Result<(McpConfigStage, std::fs::File), String> {
    const MAX_ATTEMPTS: usize = 128;
    for _ in 0..MAX_ATTEMPTS {
        let path = mcp_config_stage_path(dir, next_id());
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(target_family = "unix")]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&path) {
            Ok(file) => {
                let stage = McpConfigStage { path, armed: true };
                #[cfg(target_family = "unix")]
                {
                    use std::os::unix::fs::{MetadataExt, PermissionsExt};
                    if let Err(error) = file.set_permissions(std::fs::Permissions::from_mode(0o600))
                    {
                        drop(file);
                        drop(stage);
                        return Err(format!("restrict MCP config stage failed: {error}"));
                    }
                    let metadata = match file.metadata() {
                        Ok(metadata) => metadata,
                        Err(error) => {
                            drop(file);
                            drop(stage);
                            return Err(format!("inspect MCP config stage failed: {error}"));
                        }
                    };
                    if metadata.uid() != effective_user_id()
                        || metadata.permissions().mode() & 0o777 != 0o600
                    {
                        drop(file);
                        drop(stage);
                        return Err("MCP config staging file is not private".to_string());
                    }
                }
                return Ok((stage, file));
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("create MCP config stage failed: {error}")),
        }
    }
    Err("could not allocate a unique MCP config staging file".to_string())
}

fn create_mcp_config_stage(
    dir: &std::path::Path,
) -> Result<(McpConfigStage, std::fs::File), String> {
    create_mcp_config_stage_with_ids(dir, || {
        NEXT_MCP_CONFIG_STAGE.fetch_add(1, Ordering::Relaxed)
    })
}

#[cfg(target_family = "windows")]
fn replace_file_atomically(
    source: &std::path::Path,
    destination: &std::path::Path,
) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "Kernel32")]
    extern "system" {
        fn MoveFileExW(existing: *const u16, new: *const u16, flags: u32) -> i32;
    }

    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    let source = source
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let destination = destination
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let result = unsafe {
        MoveFileExW(
            source.as_ptr(),
            destination.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if result != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(target_family = "windows"))]
fn replace_file_atomically(
    source: &std::path::Path,
    destination: &std::path::Path,
) -> std::io::Result<()> {
    std::fs::rename(source, destination)
}

#[cfg(target_family = "unix")]
fn verify_private_mcp_config(path: &std::path::Path) -> Result<(), String> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    let metadata = std::fs::symlink_metadata(path)
        .map_err(|error| format!("inspect published MCP config failed: {error}"))?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err("published MCP config is not a regular file".to_string());
    }
    if metadata.uid() != effective_user_id() {
        return Err("published MCP config is not owned by the effective user".to_string());
    }
    if metadata.permissions().mode() & 0o777 != 0o600 {
        return Err("published MCP config permissions are not 0600".to_string());
    }
    Ok(())
}

#[cfg(not(target_family = "unix"))]
fn verify_private_mcp_config(path: &std::path::Path) -> Result<(), String> {
    let metadata = std::fs::symlink_metadata(path)
        .map_err(|error| format!("inspect published MCP config failed: {error}"))?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err("published MCP config is not a regular file".to_string());
    }
    Ok(())
}

fn write_private_mcp_config_with_publish_and_sync(
    dir: &std::path::Path,
    path: &std::path::Path,
    contents: &[u8],
    publish: impl FnOnce(&std::path::Path, &std::path::Path) -> std::io::Result<()>,
    sync_directory: impl FnOnce(&std::path::Path) -> std::io::Result<()>,
) -> Result<(), String> {
    let (mut stage, mut file) = create_mcp_config_stage(dir)?;
    let write_result = file
        .write_all(contents)
        .and_then(|()| file.sync_all())
        .map_err(|error| format!("write MCP config stage failed: {error}"));
    drop(file);
    write_result?;

    publish(&stage.path, path).map_err(|error| format!("publish MCP config failed: {error}"))?;
    stage.disarm();
    verify_private_mcp_config(path)?;
    // Publication already committed the private 0600 file. Network, FUSE, and
    // FileProvider directories may reject directory fsync; reporting failure
    // here would be false and could trigger retries after a successful rename.
    let _ = sync_directory(dir);
    Ok(())
}

fn write_private_mcp_config_with_publish(
    dir: &std::path::Path,
    path: &std::path::Path,
    contents: &[u8],
    publish: impl FnOnce(&std::path::Path, &std::path::Path) -> std::io::Result<()>,
) -> Result<(), String> {
    write_private_mcp_config_with_publish_and_sync(
        dir,
        path,
        contents,
        publish,
        |directory| {
            #[cfg(target_family = "unix")]
            {
                std::fs::File::open(directory).and_then(|handle| handle.sync_all())
            }
            #[cfg(not(target_family = "unix"))]
            {
                let _ = directory;
                Ok(())
            }
        },
    )
}

fn serialize_mcp_config(port: u16, token: &str) -> Result<Vec<u8>, String> {
    let config = serde_json::json!({
        "mcpServers": {
            "agents-ui": {
                "type": "http",
                "url": format!("http://127.0.0.1:{port}/mcp"),
                "headers": {
                    "Authorization": format!("Bearer {token}")
                }
            }
        }
    });
    serde_json::to_vec_pretty(&config).map_err(|error| format!("serialize: {error}"))
}

fn write_mcp_config_in_directory(
    dir: &std::path::Path,
    port: u16,
    token: &str,
) -> Result<std::path::PathBuf, String> {
    ensure_private_agents_ui_directory(dir)?;
    let path = dir.join(MCP_CONFIG_FILE_NAME);
    let json = serialize_mcp_config(port, token)?;
    write_private_mcp_config_with_publish(dir, &path, &json, replace_file_atomically)?;
    Ok(path)
}

/// Write the MCP config file that agents use to connect to our MCP server.
#[tauri::command]
pub async fn write_agent_mcp_config(mcp_port: Option<u16>) -> Result<String, String> {
    let port = mcp_port.unwrap_or(45557);
    let token = crate::mcp_server::get_or_init_auth_token();
    tokio::task::spawn_blocking(move || {
        let dir = agents_ui_dir()?;
        let path = write_mcp_config_in_directory(&dir, port, &token)?;
        Ok(path_to_utf8(&path, "agent MCP path")?.to_string())
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}

/// Build command parts for Claude Code CLI.
fn build_claude_cmd(
    prompt: &str,
    session_id: Option<&str>,
    settings: &AgentLaunchSettings,
    mcp_config_path: &std::path::Path,
) -> Result<Vec<String>, String> {
    let system_prompt = include_str!("agent_system_prompt.txt");

    let mut parts: Vec<String> = vec![
        "claude".into(),
        "-p".into(),
        shell_escape(prompt),
        "--output-format".into(),
        "stream-json".into(),
        "--verbose".into(),
        "--include-partial-messages".into(),
        "--mcp-config".into(),
        shell_escape(path_to_utf8(mcp_config_path, "agent MCP path")?),
    ];

    if let Some(sid) = session_id {
        parts.push("--resume".into());
        parts.push(shell_escape(sid));
    }

    // Always pre-approve our MCP tools so Claude Code doesn't prompt for permission.
    let default_tools = "mcp__agents-ui__*";
    let tools_value = match settings.allowed_tools.as_deref() {
        Some(extra) if !extra.is_empty() => format!("{default_tools},{extra}"),
        _ => default_tools.to_string(),
    };
    parts.push("--allowedTools".into());
    parts.push(shell_escape(&tools_value));

    if let Some(ref model) = settings.model {
        parts.push("--model".into());
        parts.push(shell_escape(model));
    }

    if let Some(ref effort) = settings.effort {
        parts.push("--effort".into());
        parts.push(shell_escape(effort));
    }

    parts.push("--append-system-prompt".into());
    parts.push(shell_escape(system_prompt));

    Ok(parts)
}

/// Build command parts for Codex CLI.
fn build_codex_cmd(
    prompt: &str,
    session_id: Option<&str>,
    settings: &AgentLaunchSettings,
) -> Result<Vec<String>, String> {
    let system_prompt = include_str!("agent_system_prompt.txt");

    // Write system prompt to instructions file for Codex
    let instructions_path = agents_ui_dir()?.join("codex-instructions.md");
    std::fs::write(&instructions_path, system_prompt)
        .map_err(|e| format!("write instructions: {e}"))?;

    let mut parts: Vec<String> = vec!["codex".into(), "exec".into()];

    // -m is a subcommand flag for `codex exec`, must come before the prompt.
    let model = settings
        .model
        .as_deref()
        .filter(|model| !model.trim().is_empty())
        .unwrap_or(DEFAULT_CODEX_MODEL);
    parts.push("-m".into());
    parts.push(shell_escape(model));

    // Resume uses: codex exec resume <sessionId> <prompt>
    if let Some(sid) = session_id {
        parts.push("resume".into());
        parts.push(shell_escape(sid));
    }

    parts.push(shell_escape(prompt));
    parts.push("--json".into());
    parts.push("--full-auto".into());

    parts.push("-c".into());
    parts.push(format!(
        "instructions_file={}",
        shell_escape(path_to_utf8(&instructions_path, "Codex instructions path")?)
    ));

    if let Some(effort) = settings
        .effort
        .as_deref()
        .map(str::trim)
        .filter(|e| matches!(*e, "low" | "medium" | "high" | "xhigh"))
    {
        parts.push("-c".into());
        parts.push(format!("model_reasoning_effort={effort}"));
    }

    Ok(parts)
}

/// Whether `--effort` is safe to pass to `agy` for the chosen model.
/// Passing `--effort` with no `--model` (Default) fails when the user's CLI
/// default is an orchestrator or fixed-effort model, and orchestrator or
/// already-suffixed slugs (e.g. `gemini-4-neon-high`) reject `--effort`.
fn agy_model_supports_effort(model: Option<&str>) -> bool {
    let Some(trimmed) = model.map(str::trim).filter(|m| !m.is_empty()) else {
        return false;
    };
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("orchestrator") {
        return false;
    }
    if lower.ends_with("-low")
        || lower.ends_with("-medium")
        || lower.ends_with("-high")
        || lower.ends_with("-xhigh")
        || lower.ends_with("-max")
    {
        return false;
    }
    true
}

/// Build inline `--settings` JSON that pre-approves agents-ui MCP tools for a single `agy` run.
fn build_agy_settings_json(allowed_tools: Option<&str>) -> String {
    let mut allow: Vec<String> = vec!["mcp(agents-ui/*)".to_string()];
    if let Some(extra) = allowed_tools {
        for raw in extra.split(',') {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && !allow.iter().any(|existing| existing == trimmed) {
                allow.push(trimmed.to_string());
            }
        }
    }
    serde_json::json!({
        "permissions": {
            "allow": allow,
        }
    })
    .to_string()
}

/// Build command parts for Antigravity CLI (`agy`).
fn build_agy_cmd(
    prompt: &str,
    session_id: Option<&str>,
    settings: &AgentLaunchSettings,
) -> Result<Vec<String>, String> {
    let effective_prompt = if session_id.is_none() {
        let system_prompt = include_str!("agent_system_prompt.txt").trim();
        format!("{system_prompt}\n\n{prompt}")
    } else {
        prompt.to_string()
    };

    let settings_json = build_agy_settings_json(settings.allowed_tools.as_deref());
    let mut parts: Vec<String> = vec![
        "agy".into(),
        "-p".into(),
        shell_escape(&effective_prompt),
        "--output-format".into(),
        "stream-json".into(),
        "--settings".into(),
        shell_escape(&settings_json),
    ];

    if let Some(sid) = session_id {
        parts.push("--conversation".into());
        parts.push(shell_escape(sid));
    }

    if let Some(ref model) = settings.model {
        let trimmed = model.trim();
        if !trimmed.is_empty() {
            parts.push("--model".into());
            parts.push(shell_escape(trimmed));
        }
    }

    if agy_model_supports_effort(settings.model.as_deref()) {
        if let Some(ref effort) = settings.effort {
            let trimmed = effort.trim();
            if !trimmed.is_empty() {
                parts.push("--effort".into());
                parts.push(shell_escape(trimmed));
            }
        }
    }

    Ok(parts)
}

/// Ensure the MCP server is registered with Codex before launching.
#[allow(dead_code)]
fn ensure_codex_mcp_registered(mcp_port: u16) -> Result<(), String> {
    let url = format!("http://127.0.0.1:{mcp_port}/mcp");
    let shell = default_user_shell();

    // Remove first (ignore errors if not registered), then add
    let _ = std::process::Command::new(&shell)
        .arg("-lc")
        .arg("codex mcp remove agents-ui")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();

    let status = std::process::Command::new(&shell)
        .arg("-lc")
        .arg(format!("codex mcp add agents-ui --url {}", shell_escape(&url)))
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .status()
        .map_err(|e| format!("failed to register MCP server with codex: {e}"))?;

    if !status.success() {
        // Non-fatal — Codex may still work if already registered
        eprintln!("Warning: codex mcp add returned non-zero exit code");
    }

    Ok(())
}

// A channel belongs to exactly one prompt, including its completion.
// Keep the original line events for callers that didn't supply a channel.
#[derive(Clone)]
struct AgentDelivery {
    app: tauri::AppHandle,
    id: Arc<str>,
    channel: Option<tauri::ipc::Channel<Message>>,
}

impl AgentDelivery {
    fn send(&self, message: Message) {
        if let Some(channel) = &self.channel {
            let _ = channel.send(message);
            return;
        }
        let line = |event, data: String| {
            let _ = self
                .app
                .emit(event, serde_json::json!({ "runId": self.id, "data": data }));
        };
        match message {
            Message::Output { records } => {
                for record in records {
                    if let Record::Raw(raw) = record {
                        line("agent-output", raw);
                    }
                }
            }
            Message::Stderr { lines } => {
                for data in lines {
                    line("agent-stderr", data);
                }
            }
            Message::Error { message } => line("agent-stderr", message),
            Message::Done { exit_code } => {
                let _ = self.app.emit(
                    "agent-done",
                    serde_json::json!({ "runId": self.id, "exitCode": exit_code }),
                );
            }
        }
    }

    fn forward(
        &self,
        source: impl tokio::io::AsyncRead + Unpin + Send + 'static,
        stderr: bool,
    ) -> tokio::task::JoinHandle<()> {
        let target = self.clone();
        tokio::spawn(stream::forward(
            source,
            stderr,
            self.channel.is_some(),
            move |message| target.send(message),
        ))
    }
}

/// Spawn a headless agent and stream NDJSON over its ordered channel.
#[tauri::command]
pub async fn start_agent_prompt(
    webview: tauri::Webview,
    state: tauri::State<'_, AgentState>,
    prompt: String,
    session_id: Option<String>,
    settings: Option<AgentLaunchSettings>,
    channel: Option<tauri::ipc::JavaScriptChannelId>,
    run_id: Option<String>,
) -> Result<String, String> {
    let app = webview.app_handle().clone();
    let channel = channel.map(|id| id.channel_on(webview));
    let settings = settings.unwrap_or_default();
    let run_id = run_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(generate_run_id);
    let run = state.reserve(&run_id)?;

    let binary = match settings.provider.as_deref() {
        Some("codex") => "codex",
        Some("agy") => "agy",
        _ => "claude",
    };

    // Prepare MCP config & command parts off the async worker pool.
    let token = crate::mcp_server::get_or_init_auth_token();
    let token_for_prep = token.clone();
    let prompt_for_prep = prompt;
    let session_for_prep = session_id;
    let binary_owned = binary.to_string();
    let cmd_parts = tokio::task::spawn_blocking(move || -> Result<Vec<String>, String> {
        let dir = agents_ui_dir()?;
        let mcp_config_path = dir.join("mcp-config.json");
        if !mcp_config_path.exists() {
            write_mcp_config_in_directory(&dir, 45557, &token_for_prep)?;
        }
        match binary_owned.as_str() {
            "codex" => build_codex_cmd(&prompt_for_prep, session_for_prep.as_deref(), &settings),
            "agy" => build_agy_cmd(&prompt_for_prep, session_for_prep.as_deref(), &settings),
            _ => build_claude_cmd(
                &prompt_for_prep,
                session_for_prep.as_deref(),
                &settings,
                &mcp_config_path,
            ),
        }
    })
    .await
    .map_err(|e| format!("join error: {e}"))??;

    let shell_command = cmd_parts.join(" ");
    let shell = default_user_shell();

    let mut command = Command::new(&shell);
    command
        .arg("-lc")
        .arg(&shell_command)
        .env(crate::mcp_server::MCP_TOKEN_ENV_VAR, token)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);

    let (stdout, stderr) = run.spawn(&mut command)?;

    let delivery = AgentDelivery { app, id: run_id.as_str().into(), channel };
    let stdout_reader = delivery.forward(stdout, false);
    let stderr_reader = delivery.forward(stderr, true);

    tokio::spawn(async move {
        let exit_code = run.wait().await;
        if drain_agent_output(stdout_reader, stderr_reader).await.is_err() {
            delivery.send(Message::Error { message: "Agent output reader failed".into() });
        }
        delivery.send(Message::Done { exit_code });
    });

    Ok(run_id)
}

/// Cancel a pending start or terminate a running process and its group.
#[tauri::command]
pub async fn stop_agent(
    state: tauri::State<'_, AgentState>,
    run_id: String,
) -> Result<(), String> {
    if let Some(mut child) = state.cancel(&run_id) {
        if let Some(pid) = child.id() {
            kill_process_group(pid);
        }
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
    Ok(())
}

/// Return the command string for launching an agent in a PTY terminal.
/// The frontend will pass this to create_session.
#[tauri::command]
pub async fn get_agent_terminal_command(
    provider: Option<String>,
    extra_args: Option<Vec<String>>,
) -> Result<String, String> {
    let token = crate::mcp_server::get_or_init_auth_token();
    tokio::task::spawn_blocking(move || -> Result<String, String> {
        let binary = match provider.as_deref() {
            Some("codex") => "codex",
            Some("agy") => "agy",
            _ => "claude",
        };

        let dir = agents_ui_dir()?;
        let mcp_config_path = dir.join("mcp-config.json");
        if !mcp_config_path.exists() {
            write_mcp_config_in_directory(&dir, 45557, &token)?;
        }

        let mut parts = vec![binary.to_string()];
        let has_explicit_model = extra_args
            .as_ref()
            .is_some_and(|args| args.iter().any(|arg| arg == "--model" || arg == "-m"));

        if binary == "codex" {
            // Codex uses its own global MCP registry (registered at MCP server startup)
            if !has_explicit_model {
                parts.push("--model".into());
                parts.push(DEFAULT_CODEX_MODEL.into());
            }
        } else if binary == "agy" {
            // Antigravity (agy) uses its own global MCP registry (registered at MCP server startup)
        } else {
            parts.push("--mcp-config".into());
            parts.push(shell_escape(path_to_utf8(
                &mcp_config_path,
                "agent MCP path",
            )?));
        }

        if let Some(args) = extra_args {
            append_shell_escaped_args(&mut parts, args);
        }

        Ok(parts.join(" "))
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}

fn agents_ui_dir() -> Result<std::path::PathBuf, String> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .map_err(|_| "cannot determine home directory".to_string())?;
    Ok(std::path::PathBuf::from(home).join(".agents-ui"))
}

/// Read the MCP port from the existing config file.
#[allow(dead_code)]
fn read_mcp_port_from_config(path: &std::path::Path) -> Option<u16> {
    let content = std::fs::read_to_string(path).ok()?;
    let json: serde_json::Value = serde_json::from_str(&content).ok()?;
    let url = json.get("mcpServers")?.get("agents-ui")?.get("url")?.as_str()?;
    // URL format: http://127.0.0.1:<port>/mcp
    let port_str = url.strip_prefix("http://127.0.0.1:")?.strip_suffix("/mcp")?;
    port_str.parse().ok()
}

fn generate_run_id() -> String {
    use rand_core::{OsRng, RngCore};
    let mut bytes = [0u8; 8];
    OsRng.fill_bytes(&mut bytes);
    format!(
        "agent-{}",
        bytes.iter().map(|b| format!("{b:02x}")).collect::<String>()
    )
}

// ── MCP registration with agent CLIs ────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpRegistrationResult {
    pub mcp_config_ok: bool,
    pub claude_code: RegistrationStatus,
    pub codex: RegistrationStatus,
    pub agy: RegistrationStatus,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistrationStatus {
    pub success: bool,
    pub error: Option<String>,
}

/// Register the MCP server with both Claude Code and Codex CLIs.
/// Writes the mcp-config.json with the actual port, then runs CLI commands
/// in parallel with a 10-second timeout per provider.
pub fn do_register_mcp_with_agents(port: u16, token: &str) -> McpRegistrationResult {
    // Step 1: Write mcp-config.json with the actual port
    let mcp_config_ok = match write_mcp_config_sync(port, token) {
        Ok(_) => true,
        Err(e) => {
            eprintln!("[mcp-reg] failed to write mcp-config.json: {e}");
            false
        }
    };

    let url = format!("http://127.0.0.1:{port}/mcp");
    let shell = default_user_shell();
    let timeout = std::time::Duration::from_secs(10);

    // Step 2: Register with Claude Code, Codex, and Antigravity (agy) in parallel
    let url_cc = url.clone();
    let shell_cc = shell.clone();
    let token_cc = token.to_string();
    let cc_handle = std::thread::spawn(move || {
        register_claude_code(&shell_cc, &url_cc, &token_cc, timeout)
    });

    let url_cx = url.clone();
    let shell_cx = shell.clone();
    let token_cx = token.to_string();
    let cx_handle = std::thread::spawn(move || {
        register_codex(&shell_cx, &url_cx, &token_cx, timeout)
    });

    let url_agy = url;
    let shell_agy = shell;
    let token_agy = token.to_string();
    let agy_handle = std::thread::spawn(move || {
        register_agy(&shell_agy, &url_agy, &token_agy, timeout)
    });

    let claude_code = cc_handle.join().unwrap_or(RegistrationStatus {
        success: false,
        error: Some("thread panicked".into()),
    });

    let codex = cx_handle.join().unwrap_or(RegistrationStatus {
        success: false,
        error: Some("thread panicked".into()),
    });

    let agy = agy_handle.join().unwrap_or(RegistrationStatus {
        success: false,
        error: Some("thread panicked".into()),
    });

    McpRegistrationResult {
        mcp_config_ok,
        claude_code,
        codex,
        agy,
    }
}

fn write_mcp_config_sync(port: u16, token: &str) -> Result<(), String> {
    let dir = agents_ui_dir()?;
    write_mcp_config_in_directory(&dir, port, token)?;
    Ok(())
}

fn register_claude_code(
    shell: &str,
    url: &str,
    token: &str,
    timeout: std::time::Duration,
) -> RegistrationStatus {
    // Remove first, ignore errors
    let _ = run_with_timeout(
        shell,
        "claude mcp remove agents-ui -s user",
        timeout,
    );

    let add_cmd = format!(
        "claude mcp add --transport http -s user agents-ui {} --header {}",
        shell_escape(url),
        shell_escape(&format!("Authorization: Bearer {token}"))
    );

    match run_with_timeout(shell, &add_cmd, timeout) {
        Ok(output) => parse_cli_output(output),
        Err(e) => RegistrationStatus {
            success: false,
            error: Some(e),
        },
    }
}

fn register_codex(
    shell: &str,
    url: &str,
    token: &str,
    timeout: std::time::Duration,
) -> RegistrationStatus {
    // Remove first, ignore errors
    let _ = run_with_timeout(shell, "codex mcp remove agents-ui", timeout);

    // Codex reads the bearer token from an env var at connect time. The app
    // injects MCP_TOKEN_ENV_VAR into its PTY sessions and agent processes, so
    // codex launched from inside the app authenticates transparently.
    let _ = token;
    let add_cmd = format!(
        "codex mcp add agents-ui --url {} --bearer-token-env-var {}",
        shell_escape(url),
        shell_escape(crate::mcp_server::MCP_TOKEN_ENV_VAR)
    );

    match run_with_timeout(shell, &add_cmd, timeout) {
        Ok(output) => {
            let status = parse_cli_output(output);
            if let Some(err) = &status.error {
                let lower = err.to_ascii_lowercase();
                if lower.contains("unexpected argument") || lower.contains("unrecognized") {
                    return RegistrationStatus {
                        success: false,
                        error: Some(
                            "codex CLI does not support --bearer-token-env-var; upgrade codex to use the authenticated MCP server".into(),
                        ),
                    };
                }
            }
            status
        }
        Err(e) => RegistrationStatus {
            success: false,
            error: Some(e),
        },
    }
}

fn build_agy_mcp_add_cmd(url: &str, token: &str) -> String {
    // In `agy mcp add`, flags (--type, --header) must come before <name> and <url>.
    format!(
        "agy mcp add --type http --header {} agents-ui {}",
        shell_escape(&format!("Authorization: Bearer {token}")),
        shell_escape(url)
    )
}

fn register_agy(
    shell: &str,
    url: &str,
    token: &str,
    timeout: std::time::Duration,
) -> RegistrationStatus {
    // Remove first, ignore errors
    let _ = run_with_timeout(shell, "agy mcp remove agents-ui", timeout);

    let add_cmd = build_agy_mcp_add_cmd(url, token);

    match run_with_timeout(shell, &add_cmd, timeout) {
        Ok(output) => parse_cli_output(output),
        Err(e) => RegistrationStatus {
            success: false,
            error: Some(e),
        },
    }
}

/// Parse CLI output, detecting "not found" / "not installed" patterns in stderr.
fn parse_cli_output(output: std::process::Output) -> RegistrationStatus {
    if output.status.success() {
        return RegistrationStatus { success: true, error: None };
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let combined = format!(
        "{}{}",
        stderr,
        String::from_utf8_lossy(&output.stdout).to_lowercase()
    );
    let is_not_installed = combined.contains("not found")
        || combined.contains("no such file")
        || combined.contains("command not found");
    let error_msg = if is_not_installed {
        "not installed".to_string()
    } else if stderr.is_empty() {
        format!("exit code {}", output.status.code().unwrap_or(-1))
    } else {
        stderr
    };
    RegistrationStatus {
        success: false,
        error: Some(error_msg),
    }
}

/// Drain a child pipe up to `max_bytes` while continuing to consume any excess
/// so the child process can never block on a full OS pipe buffer.
#[cfg(not(unix))]
fn drain_pipe_bounded<R: std::io::Read>(mut reader: R, max_bytes: usize) -> Vec<u8> {
    let mut captured = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if captured.len() < max_bytes {
                    let take = (max_bytes - captured.len()).min(n);
                    captured.extend_from_slice(&buf[..take]);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    captured
}

/// Run a shell command with a timeout. Drains stdout/stderr concurrently to avoid
/// pipe buffer deadlocks, isolates the child in its own process group, and always
/// reaps the process on timeout.
fn run_with_timeout(
    shell: &str,
    cmd: &str,
    timeout: std::time::Duration,
) -> Result<std::process::Output, String> {
    let mut command = std::process::Command::new(shell);
    command.arg("-lc").arg(cmd);
    run_registration_command(command, timeout)
}

fn run_registration_command(
    mut command: std::process::Command,
    timeout: std::time::Duration,
) -> Result<std::process::Output, String> {
    command
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let child = command.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "not installed".to_string()
        } else {
            format!("spawn error: {e}")
        }
    })?;

    collect_registration_output(child, timeout)
}

const REGISTRATION_CAPTURE_BYTES: usize = 64 * 1024;

#[cfg(unix)]
fn collect_registration_output(
    mut child: std::process::Child,
    timeout: std::time::Duration,
) -> Result<std::process::Output, String> {
    // Keep the diagnostic prefixes even when the CLI prints a longer log.
    // The helper continues to drain both streams up to EOF or the deadline.
    let result = crate::child_pipes::capture(
        &mut child,
        "agent registration",
        timeout,
        REGISTRATION_CAPTURE_BYTES,
        REGISTRATION_CAPTURE_BYTES,
        || "timed out".to_string(),
    );
    // An inherited pipe can stay open after the leader was reaped. Only
    // signal a process group while this child still owns its process ID.
    if result.is_err() && matches!(child.try_wait(), Ok(None)) {
        kill_process_group(child.id());
        let _ = child.kill();
        let _ = child.wait();
    }
    result.map(|(output, _)| output)
}

#[cfg(not(unix))]
fn collect_registration_output(
    mut child: std::process::Child,
    timeout: std::time::Duration,
) -> Result<std::process::Output, String> {
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_handle = std::thread::spawn(move || {
        stdout_pipe
            .map(|p| drain_pipe_bounded(p, REGISTRATION_CAPTURE_BYTES))
            .unwrap_or_default()
    });
    let stderr_handle = std::thread::spawn(move || {
        stderr_pipe
            .map(|p| drain_pipe_bounded(p, REGISTRATION_CAPTURE_BYTES))
            .unwrap_or_default()
    });

    let deadline = std::time::Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    kill_process_group(child.id());
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_handle.join();
                    let _ = stderr_handle.join();
                    return Err("timed out".to_string());
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            Err(e) => {
                kill_process_group(child.id());
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                return Err(format!("wait error: {e}"));
            }
        }
    };

    let stdout = stdout_handle.join().unwrap_or_default();
    let stderr = stderr_handle.join().unwrap_or_default();
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

/// Build a CLI command for a task that runs in a visible terminal (non-interactive, human-readable).
/// Unlike start_agent_prompt which streams JSON, this produces a command string for PTY sessions.
#[tauri::command]
pub async fn build_agent_task_command(
    prompt: String,
    settings: Option<AgentLaunchSettings>,
) -> Result<String, String> {
    let settings = settings.unwrap_or_default();
    let token = crate::mcp_server::get_or_init_auth_token();
    tokio::task::spawn_blocking(move || -> Result<String, String> {
        let dir = agents_ui_dir()?;
        let mcp_config_path = dir.join("mcp-config.json");
        if !mcp_config_path.exists() {
            write_mcp_config_in_directory(&dir, 45557, &token)?;
        }

        let binary = match settings.provider.as_deref() {
            Some("codex") => "codex",
            Some("agy") => "agy",
            _ => "claude",
        };

        let parts = match binary {
            "codex" => build_codex_task_cmd(&prompt, &settings)?,
            "agy" => build_agy_task_cmd(&prompt, &settings)?,
            _ => build_claude_task_cmd(&prompt, &settings, &mcp_config_path)?,
        };

        Ok(parts.join(" "))
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}

/// Build Claude Code command for visible terminal task (no --output-format stream-json).
fn build_claude_task_cmd(
    prompt: &str,
    settings: &AgentLaunchSettings,
    mcp_config_path: &std::path::Path,
) -> Result<Vec<String>, String> {
    let mut parts: Vec<String> = vec![
        "claude".into(),
        "-p".into(),
        shell_escape(prompt),
        "--verbose".into(),
        "--mcp-config".into(),
        shell_escape(path_to_utf8(mcp_config_path, "agent MCP path")?),
    ];

    let default_tools = "mcp__agents-ui__*";
    let tools_value = match settings.allowed_tools.as_deref() {
        Some(extra) if !extra.is_empty() => format!("{default_tools},{extra}"),
        _ => default_tools.to_string(),
    };
    parts.push("--allowedTools".into());
    parts.push(shell_escape(&tools_value));

    if let Some(ref model) = settings.model {
        parts.push("--model".into());
        parts.push(shell_escape(model));
    }

    if let Some(ref effort) = settings.effort {
        parts.push("--effort".into());
        parts.push(shell_escape(effort));
    }

    Ok(parts)
}

/// Build Codex command for visible terminal task (no --json).
fn build_codex_task_cmd(
    prompt: &str,
    settings: &AgentLaunchSettings,
) -> Result<Vec<String>, String> {
    let system_prompt = include_str!("agent_system_prompt.txt");
    let instructions_path = agents_ui_dir()?.join("codex-instructions.md");
    std::fs::write(&instructions_path, system_prompt)
        .map_err(|e| format!("write instructions: {e}"))?;

    let mut parts: Vec<String> = vec!["codex".into(), "exec".into()];

    let model = settings
        .model
        .as_deref()
        .filter(|model| !model.trim().is_empty())
        .unwrap_or(DEFAULT_CODEX_MODEL);
    parts.push("-m".into());
    parts.push(shell_escape(model));

    parts.push(shell_escape(prompt));
    parts.push("--full-auto".into());

    parts.push("-c".into());
    parts.push(format!(
        "instructions_file={}",
        shell_escape(path_to_utf8(&instructions_path, "Codex instructions path")?)
    ));

    if let Some(effort) = settings
        .effort
        .as_deref()
        .map(str::trim)
        .filter(|e| matches!(*e, "low" | "medium" | "high" | "xhigh"))
    {
        parts.push("-c".into());
        parts.push(format!("model_reasoning_effort={effort}"));
    }

    Ok(parts)
}

/// Build Antigravity (agy) command for visible terminal task (no --output-format stream-json).
fn build_agy_task_cmd(
    prompt: &str,
    settings: &AgentLaunchSettings,
) -> Result<Vec<String>, String> {
    let settings_json = build_agy_settings_json(settings.allowed_tools.as_deref());
    let mut parts: Vec<String> = vec![
        "agy".into(),
        "-p".into(),
        shell_escape(prompt),
        "--settings".into(),
        shell_escape(&settings_json),
    ];

    if let Some(ref model) = settings.model {
        let trimmed = model.trim();
        if !trimmed.is_empty() {
            parts.push("--model".into());
            parts.push(shell_escape(trimmed));
        }
    }

    if agy_model_supports_effort(settings.model.as_deref()) {
        if let Some(ref effort) = settings.effort {
            let trimmed = effort.trim();
            if !trimmed.is_empty() {
                parts.push("--effort".into());
                parts.push(shell_escape(trimmed));
            }
        }
    }

    Ok(parts)
}

/// Read and clear the MCP output buffer for a given session.
/// This bridges the MCP output buffer to the frontend for orchestration context passing.
#[tauri::command]
pub async fn read_agent_session_output(
    events: tauri::State<'_, crate::api_bridge::ApiEventBus>,
    session_id: String,
) -> Result<String, String> {
    Ok(events.output().read(&session_id, false))
}

const MAX_ORCHESTRATE_FILE_BYTES: u64 = 4 * 1024 * 1024;

/// Confine orchestrator paths to `<temp_dir>/.agents-ui/orchestrate/` (and
/// `/tmp/.agents-ui/orchestrate/` on macOS where `temp_dir()` is `/var/folders/...`)
/// with no `..` traversal components.
fn validate_orchestrate_path(raw: &str) -> Result<std::path::PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("orchestrate path is empty".to_string());
    }
    let path = std::path::Path::new(trimmed);
    if !path.is_absolute() {
        return Err("orchestrate path must be absolute".to_string());
    }
    for comp in path.components() {
        if matches!(comp, std::path::Component::ParentDir) {
            return Err("orchestrate path must not contain '..'".to_string());
        }
    }
    let mut allowed_bases = vec![std::env::temp_dir().join(".agents-ui").join("orchestrate")];
    #[cfg(target_family = "unix")]
    {
        allowed_bases.push(std::path::PathBuf::from("/tmp/.agents-ui/orchestrate"));
    }
    if !allowed_bases.iter().any(|base| path == base || path.starts_with(base)) {
        return Err("orchestrate path must be inside .agents-ui/orchestrate".to_string());
    }
    Ok(path.to_path_buf())
}

/// Create a directory (and all parent directories) within the orchestrate workspace.
/// Used by the orchestrator to create result directories for plans.
#[tauri::command]
pub async fn orchestrate_ensure_dir(path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let safe_path = validate_orchestrate_path(&path)?;
        std::fs::create_dir_all(&safe_path).map_err(|e| format!("create_dir_all failed: {e}"))?;
        #[cfg(target_family = "unix")]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&safe_path, std::fs::Permissions::from_mode(0o700));
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}

/// Read a text file within the orchestrate workspace (capped at 4 MiB, regular files only).
/// Used by the orchestrator to poll task result files.
#[tauri::command]
pub async fn orchestrate_read_file(path: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let safe_path = validate_orchestrate_path(&path)?;
        let meta = std::fs::symlink_metadata(&safe_path)
            .map_err(|e| format!("stat failed: {e}"))?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err("orchestrate file must be a regular file".to_string());
        }
        if meta.len() > MAX_ORCHESTRATE_FILE_BYTES {
            return Err(format!(
                "orchestrate file too large ({} bytes, max {MAX_ORCHESTRATE_FILE_BYTES})",
                meta.len()
            ));
        }
        std::fs::read_to_string(&safe_path).map_err(|e| format!("read failed: {e}"))
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}

/// Tauri command to register MCP server with agent CLIs.
#[tauri::command]
pub async fn register_mcp_with_agents(port: Option<u16>) -> Result<McpRegistrationResult, String> {
    let port = port
        .or_else(crate::mcp_server::current_port)
        .unwrap_or(45557);
    let token = crate::mcp_server::get_or_init_auth_token();
    let result = tokio::task::spawn_blocking(move || do_register_mcp_with_agents(port, &token))
        .await
        .map_err(|e| format!("join error: {e}"))?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    #[test]
    fn registration_keeps_both_diagnostic_prefixes_and_times_out_cleanly() {
        use std::{process::Command, time::Duration};
        let run = |script: &str, timeout| {
            let mut command = Command::new("/bin/sh");
            command.env_clear().args(["-c", script]);
            super::run_registration_command(command, timeout)
        };
        let output = run(
            "printf 'out%131072s' x; printf 'err%131072s' x >&2; exit 9",
            Duration::from_secs(3),
        )
        .unwrap();
        assert_eq!(output.status.code(), Some(9));
        assert!(output.stdout.starts_with(b"out"));
        assert!(output.stderr.starts_with(b"err"));
        assert_eq!(output.stdout.len(), 65536);
        assert_eq!(output.stderr.len(), 65536);
        assert_eq!(
            run("exec /bin/sleep 10", Duration::from_millis(100)).unwrap_err(),
            "timed out"
        );
    }

    #[test]
    fn cancelled_preparation_cannot_spawn_or_replace_another_run() {
        let state = super::AgentState::default();
        let pending = state.reserve("run").unwrap();
        assert!(state.reserve("run").is_err());
        assert!(state.cancel("run").is_none());
        let mut command = super::Command::new("unused");
        assert_eq!(pending.spawn(&mut command).unwrap_err(), "Agent start cancelled");
        drop(pending);
        assert!(state.reserve("run").is_ok());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fast_child_exit_keeps_the_final_output_line() {
        use tokio::io::AsyncReadExt;
        let state = super::AgentState::default();
        let run = state.reserve("fast").unwrap();
        let mut command = super::Command::new("/usr/bin/printf");
        command.arg("final answer")
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let (mut out, mut err) = run.spawn(&mut command).unwrap();
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let stdout = tokio::spawn(async move {
            let mut line = String::new();
            out.read_to_string(&mut line).await.unwrap();
            sender.send(line).unwrap();
        });
        let stderr = tokio::spawn(async move {
            err.read_to_end(&mut Vec::new()).await.unwrap();
        });
        super::drain_agent_output(stdout, stderr).await.unwrap();
        assert_eq!(receiver.await.unwrap(), "final answer");
        assert_eq!(run.wait().await, Some(0));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn process_exit_and_stop_wake_the_agent_without_polling_or_losing_ownership() {
        use std::time::Duration;
        let state = super::AgentState::default();
        for action in ["complete", "stop", "shutdown"] {
            let run = state.reserve("run").unwrap();
            let mut command = super::Command::new("/bin/sleep");
            command.arg(if action == "complete" { "0.03" } else { "3" })
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .process_group(0)
                .kill_on_drop(true);
            let _pipes = run.spawn(&mut command).unwrap();
            let waiter = tokio::spawn(async move { run.wait().await });
            tokio::task::yield_now().await;
            match action {
                "stop" => {
                    let mut child = state.cancel("run").unwrap();
                    assert!(state.reserve("run").is_err());
                    child.kill().await.unwrap();
                }
                "shutdown" => super::shutdown_all(&state),
                _ => {}
            }
            let status = tokio::time::timeout(Duration::from_secs(2), waiter).await.unwrap().unwrap();
            assert_eq!(status, (action == "complete").then_some(0));
            assert!(state.runs.lock().unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn completion_follows_unterminated_lines_even_with_both_pipes_inherited() {
        use super::stream::{forward, Message, Record};
        use tokio::io::AsyncWriteExt;
        // The writers stay open just as they would in a surviving descendant.
        let (mut out, stdout) = tokio::io::duplex(64);
        let (mut err, stderr) = tokio::io::duplex(64);
        out.write_all("final 🚀".as_bytes()).await.unwrap();
        err.write_all(b"diagnostic").await.unwrap();
        let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
        let other = sender.clone();
        let stdout = tokio::spawn(forward(stdout, false, true, move |m| {
            sender.send(m).unwrap()
        }));
        let stderr = tokio::spawn(forward(stderr, true, true, move |m| other.send(m).unwrap()));
        super::drain_agent_output(stdout, stderr).await.unwrap();
        let output = [receiver.try_recv().unwrap(), receiver.try_recv().unwrap()];
        assert!(output.contains(&Message::Output {
            records: vec![Record::Raw("final 🚀".into())]
        }));
        assert!(output.contains(&Message::Stderr {
            lines: vec!["diagnostic".into()]
        }));
        assert!(receiver.is_closed());
    }

    #[tokio::test]
    async fn completion_follows_surviving_reader_when_another_reader_fails() {
        let stdout = tokio::spawn(std::future::pending());
        stdout.abort();
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let stderr = tokio::spawn(async move {
            tokio::task::yield_now().await;
            sender.send("still delivered").unwrap();
        });
        assert!(super::drain_agent_output(stdout, stderr).await.is_err());
        assert_eq!(receiver.await.unwrap(), "still delivered");
    }

    #[tokio::test]
    async fn completion_follows_both_output_readers() {
        let (sender, mut receiver) = tokio::sync::mpsc::channel(2);
        let other = sender.clone();
        let stdout = tokio::spawn(async move {
            tokio::task::yield_now().await;
            sender.send("last line").await.unwrap();
        });
        let stderr = tokio::spawn(async move {
            other.send("diagnostic").await.unwrap();
        });
        super::drain_agent_output(stdout, stderr).await.unwrap();
        let mut output = [receiver.try_recv().unwrap(), receiver.try_recv().unwrap()];
        output.sort();
        assert_eq!(output, ["diagnostic", "last line"]);
    }

    use super::{
        append_shell_escaped_args, build_agy_cmd, build_agy_mcp_add_cmd, build_agy_task_cmd,
        run_with_timeout, shell_escape, validated_shell_path, AgentLaunchSettings,
    };
    #[cfg(target_family = "unix")]
    use super::{
        create_mcp_config_stage_with_ids, effective_user_id,
        ensure_private_agents_ui_directory, ensure_private_agents_ui_directory_for_uid,
        mcp_config_stage_path, replace_file_atomically, verify_private_mcp_config,
        write_mcp_config_in_directory, write_private_mcp_config_with_publish,
        write_private_mcp_config_with_publish_and_sync, MCP_CONFIG_FILE_NAME,
    };
    #[cfg(target_family = "unix")]
    use std::io::Write;

    struct TestDirectory(std::path::PathBuf);

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn test_directory(label: &str) -> TestDirectory {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "agents-ui-agent-{label}-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).expect("create agent test directory");
        TestDirectory(path)
    }

    #[test]
    fn shell_validation_preserves_an_exact_executable_path() {
        let root = test_directory("shell");
        let shell = root.0.join("  shell runner-目录  ");
        std::fs::write(&shell, "#!/bin/sh\n").expect("write test shell");
        #[cfg(target_family = "unix")]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755))
                .expect("make test shell executable");
        }
        let exact = shell.to_str().expect("test path is UTF-8").to_string();

        assert_eq!(validated_shell_path(&exact), Some(exact));
        assert_eq!(validated_shell_path("relative-shell"), None);
        assert_eq!(validated_shell_path("/definitely/missing/agents-ui-shell"), None);
        assert_eq!(validated_shell_path(root.0.to_str().unwrap()), None);
    }

    #[cfg(target_family = "unix")]
    #[test]
    fn shell_validation_rejects_a_non_executable_file() {
        let root = test_directory("non-executable-shell");
        let shell = root.0.join("shell");
        std::fs::write(&shell, "#!/bin/sh\n").expect("write test shell");
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o644))
            .expect("set non-executable permissions");
        assert_eq!(validated_shell_path(shell.to_str().unwrap()), None);
    }

    #[test]
    fn terminal_command_dynamic_arguments_are_shell_escaped() {
        let mut parts = vec!["claude".to_string(), "--mcp-config".to_string()];
        append_shell_escaped_args(
            &mut parts,
            vec![
                "/tmp/MCP path/config.json".to_string(),
                "--model".to_string(),
                "it's-$HOME-`touch owned`; echo bad".to_string(),
            ],
        );

        assert_eq!(parts[1], "--mcp-config");
        assert_eq!(parts[2], "'/tmp/MCP path/config.json'");
        assert_eq!(parts[3], "--model");
        assert_eq!(parts[4], "'it'\\''s-$HOME-`touch owned`; echo bad'");
        assert_eq!(shell_escape("--full-auto"), "--full-auto");
    }

    #[cfg(target_family = "unix")]
    #[test]
    fn mcp_config_and_agent_directory_are_private() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let root = test_directory("mcp-private");
        let dir = root.0.join(".agents-ui");
        std::fs::create_dir(&dir).expect("create agent directory");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755))
            .expect("make directory initially permissive");
        let initial_path = dir.join(MCP_CONFIG_FILE_NAME);
        std::fs::write(&initial_path, b"old").expect("create old MCP config");
        std::fs::set_permissions(&initial_path, std::fs::Permissions::from_mode(0o644))
            .expect("make old MCP config initially permissive");

        let path = write_mcp_config_in_directory(&dir, 45557, "test-bearer-token")
            .expect("write private MCP config");
        let dir_metadata = std::fs::symlink_metadata(&dir).expect("inspect agent directory");
        let file_metadata = std::fs::symlink_metadata(&path).expect("inspect MCP config");

        assert_eq!(path, dir.join(MCP_CONFIG_FILE_NAME));
        assert_eq!(dir_metadata.uid(), effective_user_id());
        assert_eq!(dir_metadata.permissions().mode() & 0o777, 0o700);
        assert!(file_metadata.is_file());
        assert!(!file_metadata.file_type().is_symlink());
        assert_eq!(file_metadata.uid(), effective_user_id());
        assert_eq!(file_metadata.permissions().mode() & 0o777, 0o600);
    }

    #[cfg(target_family = "unix")]
    #[test]
    fn existing_mcp_config_symlink_is_replaced_without_following_it() {
        use std::os::unix::fs::symlink;

        let root = test_directory("mcp-file-symlink");
        let dir = root.0.join(".agents-ui");
        ensure_private_agents_ui_directory(&dir).expect("create private agent directory");
        let victim = root.0.join("victim");
        std::fs::write(&victim, b"untouched").expect("create victim");
        let config_path = dir.join(MCP_CONFIG_FILE_NAME);
        symlink(&victim, &config_path).expect("plant MCP config symlink");

        let published = write_mcp_config_in_directory(&dir, 45557, "private-token")
            .expect("atomically replace MCP config symlink");

        assert_eq!(published, config_path);
        let metadata = std::fs::symlink_metadata(&published).expect("inspect published config");
        assert!(metadata.is_file());
        assert!(!metadata.file_type().is_symlink());
        assert_eq!(std::fs::read(&victim).unwrap(), b"untouched");
    }

    #[cfg(target_family = "unix")]
    #[test]
    fn symlinked_agent_directory_is_rejected_without_writing_outside() {
        use std::os::unix::fs::symlink;

        let root = test_directory("mcp-dir-symlink");
        let outside = test_directory("mcp-dir-outside");
        let dir = root.0.join(".agents-ui");
        symlink(&outside.0, &dir).expect("plant agent directory symlink");

        let error = write_mcp_config_in_directory(&dir, 45557, "must-not-escape")
            .expect_err("symlinked agent directory must fail closed");

        assert!(error.contains("symbolic link"), "{error}");
        assert!(!outside.0.join(MCP_CONFIG_FILE_NAME).exists());
    }

    #[cfg(target_family = "unix")]
    #[test]
    fn agent_directory_with_unexpected_owner_is_rejected_before_chmod() {
        use std::os::unix::fs::PermissionsExt;

        let root = test_directory("mcp-dir-owner");
        let dir = root.0.join(".agents-ui");
        std::fs::create_dir(&dir).expect("create agent directory");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755))
            .expect("set original directory mode");

        let error = ensure_private_agents_ui_directory_for_uid(
            &dir,
            effective_user_id().wrapping_add(1),
        )
        .expect_err("unexpected owner must fail closed");

        assert!(error.contains("not owned"), "{error}");
        assert_eq!(
            std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o755,
            "ownership must be checked before changing permissions"
        );
    }

    #[cfg(target_family = "unix")]
    #[test]
    fn preplanted_mcp_stage_symlink_is_not_followed() {
        use std::os::unix::fs::symlink;

        let root = test_directory("mcp-stage-symlink");
        let dir = root.0.join(".agents-ui");
        ensure_private_agents_ui_directory(&dir).expect("create private agent directory");
        let victim = root.0.join("victim");
        std::fs::write(&victim, b"untouched").expect("create victim");
        let planted_id = 7;
        let usable_id = 8;
        let planted = mcp_config_stage_path(&dir, planted_id);
        symlink(&victim, &planted).expect("plant staging symlink");
        let mut ids = [planted_id, usable_id].into_iter();

        let (stage, mut file) = create_mcp_config_stage_with_ids(&dir, || {
            ids.next().expect("stage allocator retried unexpectedly")
        })
        .expect("skip planted staging path");
        assert_eq!(stage.path, mcp_config_stage_path(&dir, usable_id));
        file.write_all(b"staged").expect("write staging file");
        file.sync_all().expect("sync staging file");
        drop(file);
        drop(stage);

        assert_eq!(std::fs::read(&victim).unwrap(), b"untouched");
        assert!(std::fs::symlink_metadata(&planted)
            .expect("inspect planted symlink")
            .file_type()
            .is_symlink());
    }

    #[cfg(target_family = "unix")]
    #[test]
    fn failed_publish_preserves_existing_file_and_cleans_stage() {
        let root = test_directory("mcp-publish-failure");
        let dir = root.0.join(".agents-ui");
        ensure_private_agents_ui_directory(&dir).expect("create private agent directory");
        let destination = dir.join("sentinel");
        std::fs::write(&destination, b"original").expect("write original destination");

        let error = write_private_mcp_config_with_publish(
            &dir,
            &destination,
            b"replacement",
            |_stage, _destination| Err(std::io::Error::other("injected publish failure")),
        )
        .expect_err("injected publish failure must be reported");

        assert!(error.contains("injected publish failure"), "{error}");
        assert_eq!(std::fs::read(&destination).unwrap(), b"original");
        let stages = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.starts_with(".mcp-config.json.stage-"))
            })
            .count();
        assert_eq!(stages, 0);
    }

    #[cfg(target_family = "unix")]
    #[test]
    fn unsupported_directory_sync_does_not_report_failure_after_publish() {
        let root = test_directory("mcp-directory-sync-unsupported");
        let dir = root.0.join(".agents-ui");
        ensure_private_agents_ui_directory(&dir).expect("create private agent directory");
        let destination = dir.join(MCP_CONFIG_FILE_NAME);

        write_private_mcp_config_with_publish_and_sync(
            &dir,
            &destination,
            b"private config",
            replace_file_atomically,
            |_directory| Err(std::io::Error::from_raw_os_error(libc::EINVAL)),
        )
        .expect("post-commit unsupported directory sync must be best effort");

        assert_eq!(std::fs::read(&destination).unwrap(), b"private config");
        verify_private_mcp_config(&destination).expect("published config remains private");
    }

    #[test]
    fn agy_cmd_builds_stream_json_with_permissions_and_resume() {
        let settings = AgentLaunchSettings {
            provider: Some("agy".to_string()),
            allowed_tools: Some("command(git), mcp(agents-ui/*)".to_string()),
            model: Some("gemini-4-neon".to_string()),
            effort: Some("high".to_string()),
        };

        let first = build_agy_cmd("list sessions", None, &settings).expect("build agy cmd");
        assert_eq!(first[0], "agy");
        assert_eq!(first[1], "-p");
        assert!(first[2].contains("list sessions"));
        assert!(first.contains(&"--output-format".to_string()));
        assert!(first.contains(&"stream-json".to_string()));
        assert!(first.contains(&"--settings".to_string()));
        assert!(first.contains(&"--model".to_string()));
        assert!(first.contains(&"gemini-4-neon".to_string()));
        assert!(first.contains(&"--effort".to_string()));
        assert!(first.contains(&"high".to_string()));
        assert!(!first.contains(&"--conversation".to_string()));

        // Default model (None), orchestrator models, and explicit-effort slugs must omit --effort.
        for model in [
            None,
            Some("".to_string()),
            Some("gemini-pro-orchestrator-neon".to_string()),
            Some("gemini-4-neon-high".to_string()),
        ] {
            let no_effort_settings = AgentLaunchSettings {
                provider: Some("agy".to_string()),
                allowed_tools: None,
                model,
                effort: Some("high".to_string()),
            };
            let cmd = build_agy_cmd("hi", None, &no_effort_settings).expect("build agy cmd");
            assert!(
                !cmd.contains(&"--effort".to_string()),
                "unexpected --effort in {:?}",
                cmd
            );
        }

        let resumed = build_agy_cmd("follow up", Some("conv-123"), &settings)
            .expect("build resumed agy cmd");
        assert_eq!(resumed[2], "'follow up'");
        assert!(resumed.contains(&"--conversation".to_string()));
        assert!(resumed.contains(&"conv-123".to_string()));

        let task = build_agy_task_cmd("run task", &settings).expect("build agy task cmd");
        assert_eq!(task[0], "agy");
        assert!(!task.contains(&"--output-format".to_string()));
        assert!(task.contains(&"--settings".to_string()));

        let mcp_cmd = build_agy_mcp_add_cmd("http://127.0.0.1:45557/mcp", "tok-abc");
        assert_eq!(
            mcp_cmd,
            "agy mcp add --type http --header 'Authorization: Bearer tok-abc' agents-ui http://127.0.0.1:45557/mcp"
        );
    }

    #[cfg(unix)]
    #[test]
    fn run_with_timeout_drains_large_output_and_enforces_timeout() {
        // Produce >128 KiB of stdout (exceeds typical 64 KiB pipe buffer) — must not deadlock.
        let out = run_with_timeout(
            "/bin/sh",
            "head -c 131072 /dev/zero | tr '\\0' 'x'",
            std::time::Duration::from_secs(5),
        )
        .expect("large output should complete without pipe deadlock");
        assert!(out.status.success());
        assert_eq!(out.stdout.len(), 64 * 1024);

        // Long-running command should time out promptly and be reaped cleanly.
        let err = run_with_timeout(
            "/bin/sh",
            "sleep 30",
            std::time::Duration::from_millis(150),
        )
        .expect_err("sleep 30 must time out");
        assert_eq!(err, "timed out");
    }
}
