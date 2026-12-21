//! Pixel-only compositor for the existing Project Canvas. The webview owns
//! the one window tree, keyboard, pointer capture, layout and persistence.
//! Rust projects the stack and clips native draws to the visible content.
#[cfg(debug_assertions)]
pub mod benchmark;
mod pixels;
pub(crate) use pixels::Upload;
mod scene;
pub mod terminal;

use crate::{vnc::framebuffer, workspace};
use scene::{Layer, Motion};
use serde::Deserialize;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::ffi::{c_char, c_void, CStr};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::Ordering::Relaxed;
use tauri::{AppHandle, Emitter, Manager, Webview};
use terminal::Glyph;

const SHADER: &CStr =
    match CStr::from_bytes_with_nul(concat!(include_str!("canvas.metal"), "\0").as_bytes()) {
        Ok(shader) => shader,
        Err(_) => panic!("Unexpected NUL in canvas.metal"),
    };

extern "C" {
    fn ac_prepare_pipeline(shader: *const c_char) -> bool;
    fn ac_embed(
        owner: *mut c_void,
        shader: *const c_char,
        viewport: Rect,
        width: f64,
        height: f64,
        suspended: bool,
        revision: u64,
    ) -> bool;
    fn ac_close();
    fn ac_wake();
    fn ac_clip(rect: Rect);
    fn ac_box(b: Rect, color: u32, radius: f32);
    fn ac_start_grid(token: u64, cell: Rect) -> bool;
    fn ac_end_grid(token: u64, cell: Rect);
    fn ac_row(b: Rect, cells: *const Glyph, count: usize, foreground: u32, background: u32);
    fn ac_cluster(b: Rect, cell: *const Glyph, bytes: *const u8, len: usize, fg: u32, bg: u32);
    fn ac_image(b: Rect, key: u64, src: Rect) -> bool;
    fn ac_forget(key: u64);
}

// Pipeline compilation can take several display frames. Share the job
// between startup and any early layout requests. Neither the AppKit thread
// nor Tokio workers wait synchronously for the Metal compiler.
async fn prepare_pipeline() -> bool {
    static READY: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
    READY
        .get_or_try_init(|| async {
            // SAFETY: the source has static storage. No view is accessed.
            tauri::async_runtime::spawn_blocking(|| unsafe { ac_prepare_pipeline(SHADER.as_ptr()) })
                .await
                .unwrap_or(false)
                .then_some(())
                .ok_or(())
        })
        .await
        .is_ok()
}

pub fn prewarm() {
    tauri::async_runtime::spawn(prepare_pipeline());
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[repr(C)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}
impl Rect {
    fn new(x: f64, y: f64, width: f64, height: f64) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }
    fn inside(self, width: f64, height: f64) -> bool {
        self.x >= 0.
            && self.y >= 0.
            && self.width > 0.
            && self.height > 0.
            && self.x + self.width <= width + 0.01
            && self.y + self.height <= height + 0.01
    }
}

#[derive(Deserialize)]
struct Surface {
    #[serde(default)]
    item: String,
    session: String,
    rect: Rect,
    #[serde(flatten)]
    content: Content,
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Content {
    Terminal {
        cols: usize,
        rows: usize,
        fg: u32,
        bg: u32,
    },
    Display {
        source: Rect,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    width: f64,
    height: f64,
    viewport: Rect,
    surfaces: Vec<Surface>,
    #[serde(default)]
    layers: Vec<Layer>,
    live: HashSet<String>,
    remotes: HashSet<String>,
}
impl Model {
    fn valid(&self) -> bool {
        let mut ids = HashSet::new();
        self.layers.len() <= 1024
            && self
                .layers
                .iter()
                .all(|l| !l.id.is_empty() && l.rect.bounded() && ids.insert(l.id.as_str()))
            && self.width <= 32768.
            && self.height <= 32768.
            && self.viewport.inside(self.width, self.height)
            && self.surfaces.len() <= 1024
            && self.surfaces.iter().all(|s| {
                !s.session.is_empty()
                    && (if self.layers.is_empty() {
                        s.rect.inside(self.viewport.width, self.viewport.height)
                    } else {
                        ids.contains(s.item.as_str()) && s.rect.bounded()
                    })
                    && match s.content {
                        Content::Terminal { cols, rows, .. } => {
                            (2..=600).contains(&cols)
                                && (1..=300).contains(&rows)
                                && self.live.contains(&s.session)
                        }
                        Content::Display { source } => {
                            source.inside(16384., 16384.) && self.remotes.contains(&s.session)
                        }
                    }
            })
    }
}

struct Canvas {
    app: Option<AppHandle>,
    model: Model,
    stack: scene::Stack,
    sequence: u64,
    runtime: terminal::Runtime,
    // Keep the last complete frame while an occluded terminal is resuming
    // or a new PTY size has arrived ahead of the matching layout.
    frames: Vec<Option<std::sync::Arc<terminal::Frame>>>,
    textures: HashMap<String, u64>,
    streams: HashMap<String, framebuffer::Subscription>,
    next_texture: u64,
    pending: Option<tokio::sync::oneshot::Sender<Option<Vec<String>>>>,
    painted: Vec<String>,
    activation: Option<(std::time::Instant, String)>,
    wait_until: Option<std::time::Instant>,
}
impl Canvas {
    fn new(model: Model, runtime: terminal::Runtime) -> Self {
        Self {
            app: None,
            frames: vec![None; model.surfaces.len()],
            stack: scene::Stack::new(&model),
            sequence: 0,
            model,
            runtime,
            textures: HashMap::new(),
            streams: HashMap::new(),
            next_texture: 0,
            pending: None,
            painted: vec![],
            activation: None,
            wait_until: None,
        }
    }
    fn sync(&mut self) {
        self.frames.clear();
        self.frames.resize(self.model.surfaces.len(), None);
        self.pending = None;
        self.painted.clear();
        self.sequence = 0;
        self.project(Motion::default(), true);
        self.streams.retain(|id, _| self.model.remotes.contains(id));
        self.textures.retain(|id, key| {
            if self.model.remotes.contains(id) {
                return true;
            }
            unsafe { ac_forget(*key) };
            false
        });
    }
    fn project(&mut self, motion: Motion, force: bool) {
        if motion.project(&self.model, &mut self.stack) || force {
            let next = &self.stack.projections;
            for (id, stream) in &self.streams {
                stream.set_visible(
                    self.model
                        .surfaces
                        .iter()
                        .zip(next)
                        .any(|(s, (_, clips))| &s.session == id && !clips.is_empty()),
                );
            }
            self.runtime.subscribe(
                self.model
                    .surfaces
                    .iter()
                    .zip(next)
                    .filter(|(s, (_, clips))| {
                        !clips.is_empty() && matches!(s.content, Content::Terminal { .. })
                    })
                    .map(|(s, _)| s.session.clone())
                    .collect(),
            );
        }
    }
    fn paint(&mut self) -> bool {
        let mut missing_grid = false;
        // A retry after atlas growth or a cold grid owns a new drawable.
        self.painted.clear();
        'surface: for ((s, (rect, clips)), retained) in self
            .model
            .surfaces
            .iter()
            .zip(&self.stack.projections)
            .zip(&mut self.frames)
        {
            if clips.is_empty() {
                workspace::OCCLUDED.fetch_add(1, Relaxed);
                continue;
            }
            let r = *rect;
            // Resolve once per surface so every scissor region uses a
            // coherent snapshot, even during concurrent terminal output.
            if let Content::Terminal { cols, rows, .. } = s.content {
                if let Some(frame) = self
                    .runtime
                    .frame(&s.session)
                    .filter(|f| f.cols == cols && f.lines.len() == rows)
                {
                    *retained = Some(frame);
                }
                if retained.is_none() {
                    missing_grid = true;
                    continue;
                }
            } else if !self.textures.contains_key(&s.session) {
                continue;
            }
            for &clip in clips {
                unsafe {
                    ac_clip(clip);
                }
                match s.content {
                    Content::Display { source } => unsafe {
                        if !ac_image(r, self.textures[&s.session], source) {
                            continue 'surface;
                        }
                    },
                    Content::Terminal { cols, rows, fg, bg } => {
                        let f = retained.as_ref().unwrap();
                        let cell =
                            Rect::new(r.x, r.y, r.width / cols as f64, r.height / rows as f64);

                        unsafe {
                            ac_box(r, bg, 0.);
                            for (i, lines) in f.lines.chunks(terminal::ROWS_PER_BLOCK).enumerate() {
                                let start = i * terminal::ROWS_PER_BLOCK;
                                let block = Rect {
                                    y: cell.y + start as f64 * cell.height,
                                    ..cell
                                };
                                // Adjacent scissor regions can expose different rows
                                // of the same terminal. Include glyph overhang and
                                // a full CSS pixel for device-pixel rounding.
                                let margin = cell.height * 0.1 + 1.;
                                if block.y > clip.y + clip.height + margin
                                    || block.y + cell.height * lines.len() as f64 + margin < clip.y
                                    || f.drawn[start..start + lines.len()]
                                        .iter()
                                        .all(|&end| end == 0)
                                {
                                    continue;
                                }
                                let token = f.blocks[i].wrapping_mul(0x9e3779b97f4a7c15)
                                    ^ ((fg as u64) << 24)
                                    ^ bg as u64;
                                if !ac_start_grid(token, block) {
                                    continue;
                                }
                                for (y, line) in lines.iter().enumerate() {
                                    let row = start + y;
                                    let count = f.drawn[row] as usize;
                                    if count == 0 {
                                        continue;
                                    }
                                    ac_row(
                                        Rect::new(0., y as f64, 1., 1.),
                                        line.as_ptr(),
                                        count,
                                        fg,
                                        bg,
                                    );
                                    if let Some(clusters) = &f.clusters[row] {
                                        for cluster in clusters.iter() {
                                            ac_cluster(
                                                Rect::new(cluster.column as f64, y as f64, 1., 1.),
                                                &line[cluster.column],
                                                cluster.text.as_ptr(),
                                                cluster.text.len(),
                                                fg,
                                                bg,
                                            );
                                        }
                                    }
                                }
                                ac_end_grid(token, block);
                            }
                            if let Some((x, y)) = f.cursor.filter(|&(x, y)| x < cols && y < rows) {
                                ac_box(
                                    Rect::new(
                                        cell.x + x as f64 * cell.width,
                                        cell.y + (y + 1) as f64 * cell.height - 1.,
                                        cell.width,
                                        1.,
                                    ),
                                    fg,
                                    0.,
                                );
                            }
                        }
                    }
                }
            }
            if self.pending.is_some() && !self.painted.contains(&s.item) {
                self.painted.push(s.item.clone());
            }
        }
        // A newly visible grid may still be publishing. Never acknowledge
        // a partial first drawable as a successful split switch. Bound the
        // retries so an exited or mismatched PTY leaves web rendering live.
        if missing_grid
            && self
                .wait_until
                .is_some_and(|t| std::time::Instant::now() < t)
        {
            self.painted.clear();
            return false;
        }
        self.wait_until = None;
        true
    }
}

thread_local! {
    static ACTIVE:RefCell<Option<Canvas>>=const{RefCell::new(None)};
    static REVISION:std::cell::Cell<u64>=const{std::cell::Cell::new(0)};
}

fn invalidate() {
    unsafe { ac_wake() }
}
fn close() {
    unsafe { ac_close() };
    ACTIVE.with(|c| c.borrow_mut().take());
}

pub fn shutdown(app: &AppHandle) {
    let _ = app.run_on_main_thread(|| {
        close();
        REVISION.set(0);
    });
}

#[no_mangle]
extern "C" fn ac_paint(_w: f64, _h: f64, _scale: f64) -> i32 {
    catch_unwind(AssertUnwindSafe(|| {
        ACTIVE.with(|c| {
            let Ok(mut slot) = c.try_borrow_mut() else {
                return 0;
            };
            let Some(view) = slot.as_mut() else {
                return 0;
            };
            #[cfg(debug_assertions)]
            benchmark::animate(view);
            i32::from(view.paint())
        })
    }))
    .unwrap_or(-1)
}

// Called on the main queue, outside encoding. Dropping the subscriptions
// also returns VNC to its existing web mirror without reconnecting.
#[no_mangle]
extern "C" fn ac_failed(revision: u64) {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if REVISION.get() != revision {
            return;
        }
        let app = ACTIVE.with(|c| c.borrow().as_ref().and_then(|view| view.app.clone()));
        close();
        if let Some(app) = app {
            let _ = app.emit_to("main", "native-canvas-failed", revision);
        }
    }));
}

// The previous layout may have finished rendering after the user opened a
// menu or started a gesture. Acknowledge only the current drawable.
#[no_mangle]
extern "C" fn ac_presented(revision: u64) {
    if REVISION.get() != revision {
        return;
    }
    ACTIVE.with(|c| {
        let Ok(mut slot) = c.try_borrow_mut() else {
            return;
        };
        let Some(view) = slot.as_mut() else { return };
        if let Some(tx) = view.pending.take() {
            if let Some((start, item)) = view.activation.take() {
                if view.painted.contains(&item) {
                    workspace::ACTIVATION.record(start.elapsed());
                }
            }
            let _ = tx.send(Some(std::mem::take(&mut view.painted)));
        }
    });
}

#[tauri::command]
pub fn native_canvas_motion(
    webview: Webview,
    revision: u64,
    sequence: u64,
    motion: Motion,
) -> Result<(), String> {
    if webview.label() != "main" || !motion.valid() {
        return Err("Invalid canvas movement".into());
    }
    webview
        .run_on_main_thread(move || {
            if revision != REVISION.get() {
                return;
            }
            ACTIVE.with(|c| {
                let mut slot = c.borrow_mut();
                let Some(view) = slot.as_mut() else { return };
                if view.sequence >= sequence || view.model.surfaces.is_empty() {
                    return;
                }
                view.sequence = sequence;
                view.project(motion, false);
                workspace::MOTIONS.fetch_add(1, Relaxed);
                invalidate();
            });
        })
        .map_err(|e| e.to_string())
}

// A late measurement from an old layout must never undo a hide or detach.
#[tauri::command]
pub async fn native_canvas(
    webview: Webview,
    model: Option<Model>,
    revision: u64,
) -> Result<Option<Vec<String>>, String> {
    let received = std::time::Instant::now();
    if webview.label() != "main" || model.as_ref().is_some_and(|m| !m.valid()) {
        return Err("Invalid canvas geometry or owner".into());
    }
    if model.is_some() && !prepare_pipeline().await {
        return Ok(None);
    }
    let app = webview.app_handle().clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    crate::display_recovery::with_webview_balanced(&webview, move |owner| {
        if revision <= REVISION.get() {
            let _ = tx.send(None);
            return;
        }
        REVISION.set(revision);
        let Some(m) = model else {
            close();
            let _ = tx.send(None);
            return;
        };
        let suspended = m.surfaces.is_empty();
        // SAFETY: with_webview_balanced borrows the main WKWebView on the
        // main thread. The host holds only a weak reference to it.
        if !unsafe {
            ac_embed(
                owner,
                SHADER.as_ptr(),
                m.viewport,
                m.width,
                m.height,
                suspended,
                revision,
            )
        } {
            close();
            let _ = tx.send(None);
            return;
        }
        ACTIVE.with(|c| {
            let mut slot = c.borrow_mut();
            if let Some(view) = slot.as_mut() {
                // A tab or split change. Exclude initial launch, suspended
                // overlays, gestures and layout-only updates from switching.
                view.activation = m
                    .surfaces
                    .iter()
                    .find(|next| {
                        !view.model.surfaces.is_empty()
                            && matches!(next.content, Content::Terminal { .. })
                            && !view
                                .model
                                .surfaces
                                .iter()
                                .any(|prev| prev.session == next.session)
                    })
                    .map(|next| (received, next.item.clone()));
                view.stack = scene::Stack::new(&m);
                view.model = m;
            } else {
                let mut view = Canvas::new(m, terminal::Runtime::new(app.clone()));
                view.app = Some(app);
                *slot = Some(view);
            }
            let view = slot.as_mut().unwrap();
            view.sync();
            view.wait_until =
                (!suspended).then_some(received + std::time::Duration::from_millis(48));
            if suspended {
                let _ = tx.send(Some(vec![]));
            } else {
                view.pending = Some(tx);
            }
        });
    })
    .map_err(|e| e.to_string())?;
    rx.await
        .map_err(|_| "Canvas attachment cancelled".to_string())
}

#[tauri::command]
pub async fn native_canvas_stream(
    webview: Webview,
    session: String,
    bridge: String,
    status: tauri::ipc::Channel<bool>,
) -> Result<bool, String> {
    if webview.label() != "main" {
        return Err("Invalid frame source".into());
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    webview
        .run_on_main_thread(move || {
            let attached = ACTIVE.with(|c| {
                let mut slot = c.borrow_mut();
                let Some(view) = slot.as_mut() else {
                    return false;
                };
                if !view.model.remotes.contains(&session) {
                    return false;
                }
                let Some(sub) = framebuffer::subscribe(&bridge, session.clone(), status) else {
                    return false;
                };
                view.streams.insert(session, sub);
                true
            });
            let _ = tx.send(attached);
        })
        .map_err(|e| e.to_string())?;
    Ok(rx.await.unwrap_or(false))
}

pub(crate) fn stream_pixels(
    id: &str,
    token: &std::sync::Arc<std::sync::atomic::AtomicBool>,
    width: u32,
    height: u32,
    patches: &[Upload],
    done: impl FnOnce(bool) + Send + 'static,
) {
    // Release the main-thread borrow before submission. A missing or
    // superseded subscription must also complete the worker's upload slot.
    let key = ACTIVE.with(|c| {
        let mut slot = c.borrow_mut();
        let view = slot.as_mut()?;
        if !view.streams.get(id).is_some_and(|s| s.same(token)) {
            return None;
        }
        Some(*view.textures.entry(id.to_owned()).or_insert_with(|| {
            view.next_texture += 1;
            view.next_texture
        }))
    });
    if let Some(key) = key {
        Upload::submit(key, width, height, patches, done);
    } else {
        done(false);
    }
}

#[tauri::command]
pub async fn native_canvas_pixels(
    webview: Webview,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("Invalid frame source".into());
    }
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected binary pixels".into());
    };
    let patch = pixels::Patch::parse(bytes)?;
    let [w, h, x, y, rw, rh] = patch.bounds;
    let (id, payload) = patch.decode().await?;
    let upload = Upload::stage([x, y, rw, rh], &payload, rw as usize * 4)
        .ok_or("Could not stage display pixels")?;
    drop(payload);
    let (tx, rx) = tokio::sync::oneshot::channel();
    webview
        .run_on_main_thread(move || {
            ACTIVE.with(|c| {
                let mut slot = c.borrow_mut();
                let Some(view) = slot.as_mut() else {
                    return;
                };
                if !view.model.remotes.contains(&id) {
                    return;
                }
                let key = *view.textures.entry(id).or_insert_with(|| {
                    view.next_texture += 1;
                    view.next_texture
                });
                Upload::submit(key, w, h, &[upload], move |ok| {
                    let _ = tx.send(ok);
                });
            });
        })
        .map_err(|e| e.to_string())?;
    if rx.await.unwrap_or(false) {
        Ok(())
    } else {
        Err("Display unavailable".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn teardown_completes_pending_upload_without_a_gpu_submission() {
        let token = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let (tx, rx) = std::sync::mpsc::channel();
        stream_pixels("closed", &token, 10, 10, &[], move |ok| {
            tx.send(ok).unwrap()
        });
        assert_eq!(rx.try_recv(), Ok(false));
    }

    #[test]
    fn only_paint_inside_the_canvas() {
        let model = serde_json::json!({"width":1080,"height":820,"viewport":{"x":200,"y":100,"width":880,"height":700},
            "live":["pty"],"remotes":[],"surfaces":[{"kind":"terminal","session":"pty","cols":90,"rows":25,"fg":0,"bg":0,
            "rect":{"x":20,"y":50,"width":550,"height":370}}]});
        let mut m: Model = serde_json::from_value(model).unwrap();
        assert!(m.valid());
        m.surfaces[0].rect.x = -1.;
        assert!(!m.valid());
        m.surfaces[0].rect.x = 400.;
        assert!(!m.valid());
        m.surfaces.clear();
        assert!(m.valid());
    }
}
