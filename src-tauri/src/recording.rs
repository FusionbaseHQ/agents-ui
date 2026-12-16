use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RecordingMetaV1 {
    pub schema_version: u32,
    pub created_at: u64,
    pub name: Option<String>,
    pub project_id: String,
    pub session_persist_id: String,
    pub cwd: Option<String>,
    pub effect_id: Option<String>,
    pub bootstrap_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encrypted: Option<bool>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RecordingEventV1 {
    pub t: u64,
    pub data: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum RecordingLineV1 {
    Meta(RecordingMetaV1),
    Input(RecordingEventV1),
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LoadedRecordingV1 {
    pub recording_id: String,
    pub meta: Option<RecordingMetaV1>,
    pub events: Vec<RecordingEventV1>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RecordingIndexEntryV1 {
    pub recording_id: String,
    pub meta: Option<RecordingMetaV1>,
}

pub fn sanitize_recording_id(input: &str) -> String {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return "recording".to_string();
    }
    let mut out = String::with_capacity(trimmed.len());
    for ch in trimmed.chars().take(120) {
        let ok = ch.is_ascii_alphanumeric() || ch == '-' || ch == '_';
        out.push(if ok { ch } else { '_' });
    }
    if out.is_empty() {
        "recording".to_string()
    } else {
        out
    }
}

pub fn recording_file_path(app: &AppHandle, recording_id: &str) -> Result<PathBuf, String> {
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|_| "unknown app data dir".to_string())?;
    Ok(app_data
        .join("recordings")
        .join(format!("{recording_id}.jsonl")))
}

fn recordings_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|_| "unknown app data dir".to_string())?;
    Ok(app_data.join("recordings"))
}

fn read_recording_meta(path: &PathBuf) -> Result<Option<RecordingMetaV1>, String> {
    let file = match fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("open failed: {e}")),
    };
    let reader = BufReader::new(file);

    for line in reader.lines().take(25) {
        let line = line.map_err(|e| format!("read failed: {e}"))?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed: RecordingLineV1 =
            serde_json::from_str(trimmed).map_err(|e| format!("parse failed: {e}"))?;
        if let RecordingLineV1::Meta(meta) = parsed {
            return Ok(Some(meta));
        }
    }
    Ok(None)
}

pub(crate) const MAX_RECORDING_LOAD_BYTES: u64 = 32 * 1024 * 1024;
pub(crate) const MAX_RECORDING_LOAD_EVENTS: usize = 100_000;
/// Starting a recording must never replace a previous or still-open recording.
/// Keep the per-recording limits, but leave retention decisions to the user.
pub(crate) fn create_recording_file(path: &std::path::Path) -> Result<fs::File, String> {
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(target_family = "unix")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path).map_err(|e| format!("Cannot create recording: {e}"))
}

#[tauri::command]
pub async fn load_recording(
    app: AppHandle,
    recording_id: String,
    decrypt: Option<bool>,
) -> Result<LoadedRecordingV1, String> {
    tauri::async_runtime::spawn_blocking(move || load_recording_sync(&app, recording_id, decrypt))
        .await
        .map_err(|e| format!("load_recording task failed: {e}"))?
}

pub(crate) fn load_recording_sync(
    app: &AppHandle,
    recording_id: String,
    decrypt: Option<bool>,
) -> Result<LoadedRecordingV1, String> {
    let safe_id = sanitize_recording_id(&recording_id);
    let path = recording_file_path(app, &safe_id)?;
    let file = fs::File::open(&path).map_err(|e| format!("open failed: {e}"))?;
    let file_len = file.metadata().map(|m| m.len()).unwrap_or(0);
    if file_len > MAX_RECORDING_LOAD_BYTES {
        return Err(format!(
            "recording too large to load ({file_len} bytes, max {MAX_RECORDING_LOAD_BYTES} bytes)"
        ));
    }
    let reader = BufReader::new(file);

    let mut meta: Option<RecordingMetaV1> = None;
    let mut events: Vec<RecordingEventV1> = Vec::new();
    let mut key: Option<crate::secure::ZeroizingKey> = None;
    let decrypt_allowed = decrypt.unwrap_or(true);

    let mut lines = reader.lines().peekable();
    while let Some(line_res) = lines.next() {
        let line = line_res.map_err(|e| format!("read failed: {e}"))?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed: RecordingLineV1 = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                // Tolerate a truncated trailing JSONL line (e.g. from SIGKILL or
                // power loss mid-write) instead of rendering the whole recording
                // unloadable. Mid-file corruption still fails closed.
                if lines.peek().is_none() {
                    break;
                }
                return Err(format!("parse failed: {e}"));
            }
        };
        match parsed {
            RecordingLineV1::Meta(m) => {
                if meta.is_none() {
                    meta = Some(m);
                }
            }
            RecordingLineV1::Input(mut ev) => {
                if events.len() >= MAX_RECORDING_LOAD_EVENTS {
                    return Err(format!(
                        "recording exceeds maximum event limit ({MAX_RECORDING_LOAD_EVENTS})"
                    ));
                }
                if crate::secure::is_probably_encrypted_value(&ev.data) {
                    if !decrypt_allowed {
                        return Err(
                            "Recording is encrypted. Enable Keychain encryption to replay it."
                                .to_string(),
                        );
                    }
                    if key.is_none() {
                        key = Some(crate::secure::get_or_create_master_key(app)?);
                    }
                    if let Some(key) = key.as_ref() {
                        ev.data = crate::secure::decrypt_string_with_key(
                            key.as_bytes(),
                            crate::secure::SecretContext::Recording,
                            &ev.data,
                        )?;
                    }
                }
                events.push(ev);
            }
        }
    }

    Ok(LoadedRecordingV1 {
        recording_id: safe_id,
        meta,
        events,
    })
}

pub(crate) fn get_recording_sync(
    app: &AppHandle,
    recording_id: &str,
) -> Result<Option<RecordingIndexEntryV1>, String> {
    let safe_id = sanitize_recording_id(recording_id);
    if safe_id != recording_id {
        return Ok(None);
    }
    let path = recording_file_path(app, &safe_id)?;
    if !path.is_file() {
        return Ok(None);
    }
    let meta = read_recording_meta(&path).ok().flatten();
    Ok(Some(RecordingIndexEntryV1 {
        recording_id: safe_id,
        meta,
    }))
}

#[tauri::command]
pub async fn list_recordings(app: AppHandle) -> Result<Vec<RecordingIndexEntryV1>, String> {
    tauri::async_runtime::spawn_blocking(move || list_recordings_sync(&app))
        .await
        .map_err(|e| format!("list_recordings task failed: {e}"))?
}

pub(crate) fn list_recordings_sync(app: &AppHandle) -> Result<Vec<RecordingIndexEntryV1>, String> {
    let dir = recordings_dir(app)?;
    let read_dir = match fs::read_dir(&dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("read dir failed: {e}")),
    };

    let mut out: Vec<RecordingIndexEntryV1> = Vec::new();

    for entry in read_dir {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        if path.extension().and_then(|s| s.to_str()) != Some("jsonl") {
            continue;
        }
        let recording_id = match path.file_stem().and_then(|s| s.to_str()) {
            Some(s) => s.to_string(),
            None => continue,
        };
        let meta = read_recording_meta(&path).ok().flatten();
        out.push(RecordingIndexEntryV1 { recording_id, meta });
    }

    out.sort_by(|a, b| {
        let a_created = a.meta.as_ref().map(|m| m.created_at).unwrap_or(0);
        let b_created = b.meta.as_ref().map(|m| m.created_at).unwrap_or(0);
        b_created.cmp(&a_created)
    });

    Ok(out)
}

#[tauri::command]
pub async fn delete_recording(app: AppHandle, recording_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || delete_recording_sync(&app, recording_id))
        .await
        .map_err(|e| format!("delete_recording task failed: {e}"))?
}

pub(crate) fn delete_recording_sync(app: &AppHandle, recording_id: String) -> Result<(), String> {
    let safe_id = sanitize_recording_id(&recording_id);
    let path = recording_file_path(app, &safe_id)?;
    match fs::remove_file(&path) {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("delete failed: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_recording_id_strips_path_traversal() {
        assert_eq!(sanitize_recording_id("../evil/rec"), "___evil_rec");
        assert_eq!(sanitize_recording_id("   "), "recording");
        assert_eq!(sanitize_recording_id("rec_123-abc"), "rec_123-abc");
    }

    #[test]
    fn starting_recordings_preserves_history_and_open_files() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!(
            "agents-ui-rec-retention-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let first = dir.join("first.jsonl");
        let mut active = create_recording_file(&first).unwrap();
        active.write_all(b"before").unwrap();
        for i in 0..101 {
            create_recording_file(&dir.join(format!("{i}.jsonl"))).unwrap();
        }
        assert!(create_recording_file(&first).is_err());
        active.write_all(b"after").unwrap();
        assert_eq!(fs::read(&first).unwrap(), b"beforeafter");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 102);
        fs::remove_dir_all(dir).unwrap();
    }
}
