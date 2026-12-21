//! Rust owns each native player, its seek queue, frame index and byte cache.
//! AVFoundation supplies the decoder, synchronized clock and display layer.
//! The UI receives only metadata and transport state.
#[cfg(target_os = "macos")]
mod apple;
#[cfg(all(target_os = "macos", debug_assertions))]
pub use apple::diagnostic::run as diagnostic;
mod cache;
mod index;
mod source;
mod surface;
mod tags;
#[cfg(test)]
pub(crate) mod tests;
mod transport;

use cache::Cache;
use index::Index;
use rand_core::{OsRng, RngCore};
use serde::Serialize;
use source::Location;
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, LazyLock, Mutex,
};
use std::time::Duration;
use tokio::sync::{Mutex as AsyncMutex, OnceCell};

type Result<T> = std::result::Result<T, String>;
// Small pages let a decoder skip the media between closely spaced moof
// headers. Ordinary playback still groups adjacent pages into large reads.
const PAGE: u64 = 8 * 1024;
const AUDIO_HEADER: u64 = 64 * 1024;
const MAX_BATCH: u64 = 2 * 1024 * 1024 / PAGE;
const MAX_STREAMS: usize = 32;
const MAX_FILE_SIZE: u64 = (1 << 53) - 1;

#[derive(Clone, Copy, PartialEq, Eq)]
struct Format {
    ext: &'static str,
    mime: &'static str,
    video: bool,
}

fn format(path: &str) -> Result<Format> {
    let suffix = std::path::Path::new(path)
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let (ext, mime) = match suffix.as_str() {
        "mp4" => ("mp4", "video/mp4"),
        "m4v" => ("m4v", "video/mp4"),
        "mov" | "qt" => ("mov", "video/quicktime"),
        "webm" => ("webm", "video/webm"),
        "mkv" => ("mkv", "video/x-matroska"),
        "ogv" => ("ogv", "video/ogg"),
        "avi" => ("avi", "video/x-msvideo"),
        "mpg" | "mpeg" => ("mpg", "video/mpeg"),
        "3gp" => ("3gp", "video/3gpp"),
        "mp3" => ("mp3", "audio/mpeg"),
        "m4a" | "m4b" => ("m4a", "audio/mp4"),
        "aac" => ("aac", "audio/aac"),
        "wav" | "wave" => ("wav", "audio/wav"),
        "aiff" | "aif" | "aifc" => ("aiff", "audio/aiff"),
        "caf" => ("caf", "audio/x-caf"),
        "flac" => ("flac", "audio/flac"),
        "oga" | "ogg" | "opus" => ("ogg", "audio/ogg"),
        "weba" => ("weba", "audio/webm"),
        _ => return Err("Select a supported audio or video file.".into()),
    };
    Ok(Format {
        ext,
        mime,
        video: mime.starts_with("video/"),
    })
}

struct Asset {
    bytes: Cache,
    format: Format,
    index: OnceCell<Option<Index>>,
}

#[derive(Default)]
struct Activity {
    playing: AtomicBool,
    ahead: AtomicBool,
    epoch: AtomicU64,
    pages: AtomicU64,
    horizon: AtomicU64,
    decode: Mutex<Option<(u64, u64)>>,
}

struct Session {
    asset: Arc<Asset>,
    audio_duration: Option<f64>,
    slot: Slot,
    activity: Activity,
    closed: AtomicBool,
    error: Mutex<Option<String>>,
}

type Slot = Arc<FileSlot>;

#[derive(Default)]
struct FileSlot {
    saved: AsyncMutex<Option<Arc<Asset>>>,
    idle: AtomicU64,
}

#[derive(Default)]
struct Library {
    streams: HashMap<String, Arc<Session>>,
    files: HashMap<Location, Slot>,
    generation: u64,
}

static LIBRARY: LazyLock<Mutex<Library>> = LazyLock::new(Default::default);

fn lookup(id: &str) -> Result<Arc<Session>> {
    LIBRARY
        .lock()
        .unwrap()
        .streams
        .get(id)
        .cloned()
        .ok_or_else(|| "This media tab has closed.".to_owned())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenMedia {
    id: String,
    size: u64,
    extension: &'static str,
    mime: &'static str,
    video: bool,
    tags: tags::Tags,
}

fn reap(slot: Slot) {
    // Switching tabs can unmount the element. Keep a small window for a
    // warm reopen, while always revalidating the version on the next open.
    let ticket = slot.idle.fetch_add(1, Ordering::Relaxed) + 1;
    let weak = Arc::downgrade(&slot);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(90)).await;
        let mut library = LIBRARY.lock().unwrap();
        let Some(slot) = weak.upgrade() else { return };
        if Arc::strong_count(&slot) == 2 && slot.idle.load(Ordering::Relaxed) == ticket {
            library.files.retain(|_, entry| !Arc::ptr_eq(entry, &slot));
        }
    });
}

async fn open_asset(location: Location, slot: &Slot, format: Format) -> Result<Arc<Asset>> {
    let remote = location.target.is_some();
    let mut saved = slot.saved.lock().await;
    let previous = saved
        .as_ref()
        .filter(|a| a.bytes.check().is_ok())
        .map(|a| a.bytes.stamp.clone());
    let generation = crate::ssh_fs::current_ssh_transfer_generation();
    let opened = tauri::async_runtime::spawn_blocking(move || {
        location.open(generation, previous.as_deref())
    })
    .await
    .map_err(|_| "Opening media failed.")??;
    if opened.size == 0 {
        return Err("This media file is empty.".into());
    }
    if opened.size > MAX_FILE_SIZE {
        return Err("This file is too large for the media decoder.".into());
    }
    if let Some(asset) = &*saved {
        if opened.stamp == asset.bytes.stamp && asset.bytes.check().is_ok() {
            return Ok(asset.clone());
        }
        asset.bytes.stale.store(true, Ordering::Release);
    }
    let asset = Arc::new(Asset {
        bytes: Cache::new(opened, remote),
        format,
        index: OnceCell::new(),
    });
    *saved = Some(asset.clone());
    Ok(asset)
}

#[tauri::command]
pub async fn open_media(
    webview: tauri::Webview,
    root: String,
    path: String,
    target: Option<String>,
) -> Result<OpenMedia> {
    if webview.label() != "main" {
        return Err("Invalid media player request.".into());
    }
    open(root, path, target).await
}

async fn open(root: String, path: String, target: Option<String>) -> Result<OpenMedia> {
    let format = format(&path)?;
    let location = Location::new(root, path, target)?;
    let mut key = [0u8; 20];
    OsRng
        .try_fill_bytes(&mut key)
        .map_err(|_| "Could not allocate media handle.")?;
    let id = key.iter().map(|b| format!("{b:02x}")).collect::<String>();
    let (slot, generation) = {
        let mut lib = LIBRARY.lock().unwrap();
        if lib.streams.len() >= MAX_STREAMS {
            return Err("Close another media player and retry.".into());
        }
        if lib.files.len() >= MAX_STREAMS + 8 {
            lib.files.retain(|_, s| Arc::strong_count(s) > 1);
            if lib.files.len() >= MAX_STREAMS * 2 && !lib.files.contains_key(&location) {
                return Err("Too many media files are opening.".into());
            }
        }
        (
            lib.files.entry(location.clone()).or_default().clone(),
            lib.generation,
        )
    };
    let result = async {
        let asset = open_asset(location, &slot, format).await?;
        let size = asset.bytes.size;
        let prefix = if format.video { PAGE } else { AUDIO_HEADER };
        let head = asset.bytes.read(0, size.min(prefix) as usize, 1).await?;
        let mut tags = tags::parse(&head);
        let audio_duration = tags.audio_duration(&head, &asset.bytes).await;
        asset.bytes.check()?;
        let mut lib = LIBRARY.lock().unwrap();
        if lib.generation != generation {
            return Err("Media open cancelled.".into());
        }
        if lib.streams.len() >= MAX_STREAMS {
            return Err("Close another media player and retry.".into());
        }
        lib.streams.insert(
            id.clone(),
            Arc::new(Session {
                asset,
                audio_duration,
                slot: slot.clone(),
                activity: Activity::default(),
                closed: AtomicBool::new(false),
                error: Mutex::new(None),
            }),
        );
        Ok(OpenMedia {
            id,
            size,
            extension: format.ext,
            mime: format.mime,
            video: format.video,
            tags,
        })
    }
    .await;
    if result.is_err() {
        reap(slot);
    }
    result
}

#[tauri::command]
pub fn release_media(id: String) {
    let session = LIBRARY.lock().unwrap().streams.remove(&id);
    if let Some(session) = session {
        session.closed.store(true, Ordering::Release);
        #[cfg(target_os = "macos")]
        apple::close(id);
        reap(session.slot.clone());
    }
}

pub fn reset() {
    let mut lib = LIBRARY.lock().unwrap();
    lib.generation = lib.generation.wrapping_add(1);
    for (_, session) in lib.streams.drain() {
        session.closed.store(true, Ordering::Release);
        session.asset.bytes.revoked.store(true, Ordering::Release);
    }
    lib.files.clear();
    drop(lib);
    #[cfg(target_os = "macos")]
    apple::reset();
}

impl Session {
    fn check(&self) -> Result<()> {
        if self.closed.load(Ordering::Acquire) {
            return Err("Media session ended.".into());
        }
        self.asset.bytes.check()
    }

    fn batch(&self) -> u64 {
        if self.activity.playing.load(Ordering::Relaxed) {
            self.activity
                .pages
                .load(Ordering::Relaxed)
                .clamp(1, MAX_BATCH)
        } else if self.asset.format.video {
            192 * 1024 / PAGE
        } else {
            AUDIO_HEADER / PAGE
        }
    }

    fn preview(self: &Arc<Self>, time: f64, delta: f64) {
        let cache = &self.asset.bytes;
        if !cache.remote || self.check().is_err() {
            return;
        }
        let Some(Some(index)) = self.asset.index.get() else {
            return;
        };
        let Some((first, need, end)) = index.preview_pages(time, delta) else {
            if let Some(offset) = index.sync_offset(time) {
                self.prefetch(offset / PAGE);
            }
            return;
        };
        // At most two background reads across all players, shared with
        // foreground requests. Skip busy pages and don't enqueue stale hints.
        *self.activity.decode.lock().unwrap() = Some((first, end));
        // Limit the synchronous cache probe, even for long GOPs with
        // unusually large frames. The demand path continues the span.
        if !cache.missing(first, need.min(first + MAX_BATCH * 2)) {
            return;
        }
        let session = self.clone();
        let epoch = self.activity.epoch.fetch_add(1, Ordering::AcqRel) + 1;
        tauri::async_runtime::spawn(async move {
            if session.check().is_ok() && session.activity.epoch.load(Ordering::Acquire) == epoch {
                let reverse = delta < 0. && end - first <= MAX_BATCH;
                session
                    .asset
                    .bytes
                    .warm(first, end.min(first + MAX_BATCH * 3), reverse)
                    .await;
            }
        });
    }

    fn prefetch(self: &Arc<Self>, page: u64) {
        let cache = &self.asset.bytes;
        if !cache.remote || self.check().is_err() || self.activity.ahead.load(Ordering::Relaxed) {
            return;
        }
        let n = self.batch();
        let Some((first, mut end)) =
            cache.forward(page, n, self.activity.playing.load(Ordering::Relaxed))
        else {
            return;
        };
        let horizon = self.activity.horizon.load(Ordering::Relaxed);
        if horizon > 0 {
            end = end.min(horizon);
            if first >= end {
                return;
            }
        }
        if self.activity.ahead.swap(true, Ordering::AcqRel) {
            return;
        }
        let epoch = self.activity.epoch.load(Ordering::Acquire);
        let session = self.clone();
        tauri::async_runtime::spawn(async move {
            if session.check().is_ok() && session.activity.epoch.load(Ordering::Acquire) == epoch {
                session.asset.bytes.warm(first, end, false).await;
            }
            session.activity.ahead.store(false, Ordering::Release);
        });
    }

    async fn read(self: &Arc<Self>, start: u64, length: usize) -> Result<Vec<u8>> {
        self.check()?;
        // A tiny read during opening is usually a container header. During
        // playback even a 6-byte AAC packet can precede a large video frame.
        let metadata = length < 128
            || (self.asset.format.video
                && (self.asset.index.get().is_none()
                    || (length < PAGE as usize
                        && self.asset.index.get().and_then(Option::as_ref).is_none())));
        let playing = self.activity.playing.load(Ordering::Acquire);
        let mut batch = if metadata && !playing {
            1
        } else {
            self.batch()
        };
        let horizon = self.activity.horizon.load(Ordering::Relaxed);
        if horizon > 0 {
            batch = batch.min(horizon.saturating_sub(start / PAGE).max(batch / 3).max(1));
        }
        if let Some((first, end)) = *self.activity.decode.lock().unwrap() {
            if (first..end).contains(&(start / PAGE)) {
                batch = (end - start / PAGE).min(MAX_BATCH);
            }
        }
        let result = self
            .asset
            .bytes
            .read_range(start, length, batch, playing && self.asset.bytes.remote)
            .await;
        self.check()?;
        if let Err(e) = &result {
            *self.error.lock().unwrap() = Some(e.clone());
        } else {
            self.after_read(start, length);
        }
        result
    }

    fn after_read(self: &Arc<Self>, start: u64, length: usize) {
        if self.asset.bytes.remote && self.activity.playing.load(Ordering::Acquire) {
            self.prefetch((start + length as u64).div_ceil(PAGE));
        }
    }

    fn distant(&self, offset: u64) -> bool {
        let horizon = self.activity.horizon.load(Ordering::Relaxed);
        horizon > 0
            && offset / PAGE >= horizon
            && self
                .asset
                .index
                .get()
                .and_then(Option::as_ref)
                .is_some_and(|index| index.before_last_sync(offset))
    }
}

fn media_activity(
    stream: &Arc<Session>,
    playing: bool,
    seeking: bool,
    time: f64,
    duration: f64,
    rate: f64,
) {
    if !duration.is_finite() || duration <= 0. || !time.is_finite() || !rate.is_finite() {
        return;
    }
    let activity = &stream.activity;
    activity.horizon.store(0, Ordering::Relaxed);
    *activity.decode.lock().unwrap() = None;
    let pages = (stream.asset.bytes.size as f64 / duration * rate.clamp(0.25, 4.) / PAGE as f64)
        .ceil()
        .clamp((AUDIO_HEADER / PAGE) as f64, MAX_BATCH as f64) as u64;
    activity.pages.store(pages, Ordering::Relaxed);
    activity.playing.store(playing, Ordering::Release);
    activity.epoch.fetch_add(1, Ordering::Release);
    // Warm the actual keyframe, never a guess at a percentage of a VBR
    // file. The decoder takes over as soon as its first request arrives.
    if seeking {
        stream.preview(time, 0.);
    } else if playing {
        if let Some(Some(index)) = stream.asset.index.get() {
            if let Some(offset) = index.sync_offset(time) {
                stream.prefetch(offset / PAGE);
            }
        }
    }
}

use surface::Layout;
use transport::{Command, Settings, Snapshot};

#[tauri::command]
pub async fn attach_media(
    webview: tauri::Webview,
    id: String,
    settings: Settings,
    time: f64,
    events: tauri::ipc::Channel<Snapshot>,
) -> Result<()> {
    if webview.label() != "main" || !settings.valid() || !time.is_finite() {
        return Err("Invalid media player request.".into());
    }
    let stream = lookup(&id)?;
    stream.check()?;
    #[cfg(target_os = "macos")]
    return apple::attach(&webview, id, stream, settings, time, events).await;
    #[cfg(not(target_os = "macos"))]
    Err("Native playback requires macOS.".into())
}

#[tauri::command]
pub fn media_control(
    webview: tauri::Webview,
    id: String,
    command: Command,
    revision: u64,
) -> Result<()> {
    if webview.label() != "main" {
        return Err("Invalid player window.".into());
    }
    #[cfg(target_os = "macos")]
    apple::control(id, command, revision);
    Ok(())
}

#[tauri::command]
pub fn media_layout(
    webview: tauri::Webview,
    id: String,
    layout: Option<Layout>,
    revision: u64,
) -> Result<()> {
    if webview.label() != "main" || layout.as_ref().is_some_and(|l| !l.valid()) {
        return Err("Invalid player layout.".into());
    }
    #[cfg(target_os = "macos")]
    apple::layout(id, layout, revision);
    Ok(())
}

#[tauri::command]
pub async fn media_frame(
    webview: tauri::Webview,
    id: String,
    width: u32,
    height: u32,
) -> Result<tauri::ipc::Response> {
    if webview.label() != "main" || !(1..=4096).contains(&width) || !(1..=4096).contains(&height) {
        return Err("Invalid media capture request.".into());
    }
    #[cfg(target_os = "macos")]
    return apple::capture(id, width, height)
        .await
        .map(tauri::ipc::Response::new);
    #[cfg(not(target_os = "macos"))]
    Err("Native playback requires macOS.".into())
}
