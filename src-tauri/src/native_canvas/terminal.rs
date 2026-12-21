//! One persistent grid per live PTY. The emitter advances VT state even when
//! the project is hidden. Presentation borrows immutable dirty rows. Only the
//! original input host replies to terminal queries and negotiates grid size.
use crate::pty::AppState;
use alacritty_terminal::{
    event::VoidListener,
    grid::Dimensions,
    index::{Column, Line},
    term::{
        cell::{Cell, Flags},
        LineDamageBounds, Term, TermDamage, TermMode,
    },
    vte::ansi::{Color, NamedColor, Processor},
};
use std::collections::{HashMap, HashSet};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

#[derive(Clone, Copy, PartialEq, Eq)]
struct Size(usize, usize);
impl Dimensions for Size {
    fn total_lines(&self) -> usize {
        self.1
    }
    fn screen_lines(&self) -> usize {
        self.1
    }
    fn columns(&self) -> usize {
        self.0
    }
}

#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Glyph {
    pub code: u32,
    pub fg: u32,
    pub bg: u32,
    pub style: u32,
}
// Outside the entire 24-bit RGB range. A literal colour must never
// accidentally follow a theme change. Keep these in sync with host.m.
const DEFAULT_FG: u32 = 1 << 24;
const DEFAULT_BG: u32 = 2 << 24;
const UNDERLINE: u32 = 4;
const CLUSTER: u32 = 8;
const STRIKE: u32 = 16;
const DIM: u32 = 32;
const ITALIC: u32 = 64;

pub struct Cluster {
    pub column: usize,
    pub text: String,
}

// A cursor move or a single changed prompt should not regenerate the
// vertex buffer of an entire terminal. Keep draw calls bounded too.
pub(super) const ROWS_PER_BLOCK: usize = 6;
#[derive(Clone, Default)]
pub struct Frame {
    // Per engine, including cursor-only publications that reuse every mesh.
    revision: u64,
    pub blocks: Vec<u64>,
    pub lines: Vec<Arc<[Glyph]>>,
    // The full cells remain available for history, selection and copy.
    // Only the drawn prefix needs to cross the FFI on a mesh miss.
    pub drawn: Vec<u16>,
    // Keep the common case at 16 bytes per cell. Only rows with combining
    // marks need the full grapheme strings for Core Text.
    pub clusters: Vec<Option<Arc<[Cluster]>>>,
    pub cols: usize,
    pub cursor: Option<(usize, usize)>,
    pub offset: usize,
}
#[cfg(test)]
impl Frame {
    pub fn copy(&self, a: usize, b: usize) -> String {
        if self.cols == 0 {
            return String::new();
        }
        let mut lines = Vec::new();
        for (row, line) in self.lines.iter().enumerate() {
            let from = a.min(b).saturating_sub(row * self.cols).min(line.len());
            let to = (a.max(b) + 1)
                .saturating_sub(row * self.cols)
                .min(line.len());
            if from >= to {
                continue;
            }
            let mut text = String::new();
            for col in from..to {
                let g = line[col];
                if g.style & CLUSTER != 0 {
                    let extra = self.clusters[row].as_ref().unwrap();
                    text.push_str(&extra.iter().find(|c| c.column == col).unwrap().text);
                } else if g.code != 0 {
                    text.push(char::from_u32(g.code).unwrap());
                }
            }
            lines.push(text.trim_end().to_owned());
        }
        lines.join("\n")
    }
}

fn color(c: Color, bright: bool) -> u32 {
    // Match the existing xterm 5 palette when switching focus.
    const ANSI: [u32; 16] = [
        0x2e3436, 0xcc0000, 0x4e9a06, 0xc4a000, 0x3465a4, 0x75507b, 0x06989a, 0xd3d7cf, 0x555753,
        0xef2929, 0x8ae234, 0xfce94f, 0x729fcf, 0xad7fa8, 0x34e2e2, 0xeeeeec,
    ];
    let i = match c {
        Color::Spec(rgb) => return (rgb.r as u32) << 16 | (rgb.g as u32) << 8 | rgb.b as u32,
        Color::Named(NamedColor::Background) => return DEFAULT_BG,
        Color::Named(n) => n as u32,
        Color::Indexed(i) => i as u32,
    };
    match i {
        0..=7 if bright => ANSI[i as usize + 8],
        0..=15 => ANSI[i as usize],
        16..=231 => {
            let n = i - 16;
            let f = |v: u32| if v == 0 { 0 } else { 55 + 40 * v };
            f(n / 36) << 16 | f(n / 6 % 6) << 8 | f(n % 6)
        }
        232..=255 => (8 + (i - 232) * 10) * 0x10101,
        _ => DEFAULT_FG,
    }
}

impl Glyph {
    fn drawn(&self) -> bool {
        self.code > 32 || self.bg != DEFAULT_BG || self.style & (UNDERLINE | CLUSTER | STRIKE) != 0
    }

    fn new(cell: &Cell) -> Self {
        let flags = cell.flags;
        let (mut fg, mut bg) = (
            color(cell.fg, flags.contains(Flags::BOLD)),
            color(cell.bg, false),
        );
        if flags.contains(Flags::INVERSE) {
            std::mem::swap(&mut fg, &mut bg);
        }
        let code = if flags.contains(Flags::WIDE_CHAR_SPACER) {
            0
        } else if flags.contains(Flags::HIDDEN) {
            32
        } else {
            cell.c as u32
        };
        Self {
            code,
            fg,
            bg,
            style: (flags.contains(Flags::BOLD) as u32)
                | ((flags.contains(Flags::WIDE_CHAR) as u32) << 1)
                | ((flags.intersects(Flags::ALL_UNDERLINES) as u32) * UNDERLINE)
                | ((flags.contains(Flags::STRIKEOUT) as u32) * STRIKE)
                | ((flags.contains(Flags::DIM) as u32) * DIM)
                | ((flags.contains(Flags::ITALIC) as u32) * ITALIC)
                | if !flags.intersects(Flags::WIDE_CHAR_SPACER | Flags::HIDDEN)
                    && cell.zerowidth().is_some_and(|s| !s.is_empty())
                {
                    CLUSTER
                } else {
                    0
                },
        }
    }
}

struct Screen {
    term: Term<VoidListener>,
    parser: Processor,
    size: Size,
    frame: Arc<Frame>,
    damage: Vec<LineDamageBounds>,
    history: Option<Arc<History>>,
    prepared: bool,
}
impl Screen {
    fn new(size: Size) -> Self {
        let options = alacritty_terminal::term::Config {
            scrolling_history: 5000,
            ..Default::default()
        };
        Self {
            term: Term::new(options, &size, VoidListener),
            parser: Processor::new(),
            size,
            frame: Arc::default(),
            damage: Vec::new(),
            history: None,
            prepared: false,
        }
    }
    // A cold subscription always schedules its own snapshot. Otherwise,
    // the first mutation of a published grid wakes the worker. Until the
    // next publication it will see every further mutation under this lock.
    // No repeated queue locks or session ID allocations during a burst.
    fn invalidate(&mut self) -> bool {
        self.history = None;
        std::mem::take(&mut self.prepared)
    }

    fn publish(&mut self) -> Arc<Frame> {
        let cols = self.size.0;
        let rows = self.size.1;
        let offset = self.term.grid().display_offset();
        let geometry = self.frame.cols != cols || self.frame.lines.len() != rows;
        let all = geometry || self.frame.offset != offset;
        self.damage.clear();
        match self.term.damage() {
            TermDamage::Partial(lines) if !all => self.damage.extend(lines),
            _ => self
                .damage
                .extend((0..rows).map(|row| LineDamageBounds::new(row, 0, cols - 1))),
        }
        let grid = self.term.grid();
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(1);

        // A snapshot held by Metal is immutable. Reuse an unshared frame
        // and copy only modified rows when a reader still owns the old one.
        let f = Arc::make_mut(&mut self.frame);
        f.revision += 1;
        f.lines.resize_with(rows, || Arc::from([]));
        f.clusters.resize_with(rows, || None);
        f.drawn.resize(rows, 0);
        f.blocks.resize(rows.div_ceil(ROWS_PER_BLOCK), 0);
        f.cols = cols;
        f.offset = offset;
        let mut changed = 0;
        for bounds in &self.damage {
            let row = bounds.line;
            if row >= rows {
                continue;
            }
            let source = &grid[Line(row as i32 - offset as i32)];
            let old = &mut f.lines[row];
            let mut refresh_clusters = f.clusters[row].is_some();
            let dirty_end;
            if old.len() != cols {
                dirty_end = cols;
                f.drawn[row] = 0;
                *old = source[..].iter().take(cols).map(Glyph::new).collect();
                refresh_clusters |= old.iter().any(|g| g.style & CLUSTER != 0);
            } else {
                // A caret move damages both positions, even when no glyph
                // changed. Include the other half of wide characters.
                let start = bounds.left.saturating_sub(1).min(cols);
                let end = bounds.right.saturating_add(2).min(cols);
                let Some(first) = (start..end).find(|&col| {
                    let cell = &source[Column(col)];
                    if old[col] != Glyph::new(cell) {
                        return true;
                    }
                    // Marks can change without changing the base scalar.
                    // Compare in place so a caret on an accented character
                    // can keep its existing row and Metal buffer.
                    old[col].style & CLUSTER != 0
                        && !f.clusters[row].as_ref().is_some_and(|marks| {
                            marks
                                .binary_search_by_key(&col, |c| c.column)
                                .is_ok_and(|at| {
                                    marks[at].text.chars().skip(1).eq(cell
                                        .zerowidth()
                                        .unwrap_or_default()
                                        .iter()
                                        .copied())
                                })
                        })
                }) else {
                    if geometry {
                        f.blocks[row / ROWS_PER_BLOCK] = NEXT.fetch_add(1, Ordering::Relaxed);
                    }
                    continue;
                };
                dirty_end = end;
                let dest = Arc::make_mut(old);
                for i in first..end {
                    dest[i] = Glyph::new(&source[Column(i)]);
                    refresh_clusters |= dest[i].style & CLUSTER != 0;
                }
            }
            // A change before the last painted cell cannot affect the
            // extent. A cursor move never reaches this scan.
            if f.drawn[row] as usize <= dirty_end {
                f.drawn[row] = old[..dirty_end]
                    .iter()
                    .rposition(Glyph::drawn)
                    .map_or(0, |col| (col + 1) as u16);
            }
            if refresh_clusters {
                let mut clusters = Vec::new();
                for (column, glyph) in old.iter().enumerate() {
                    if glyph.style & CLUSTER == 0 {
                        continue;
                    }
                    let cell = &source[Column(column)];
                    let mut text = cell.c.to_string();
                    text.extend(cell.zerowidth().unwrap_or_default());
                    clusters.push(Cluster { column, text });
                }
                f.clusters[row] = (!clusters.is_empty()).then(|| Arc::from(clusters));
            }
            changed += 1;
            f.blocks[row / ROWS_PER_BLOCK] = NEXT.fetch_add(1, Ordering::Relaxed);
        }
        crate::workspace::DIRTY_ROWS.fetch_add(changed, Ordering::Relaxed);
        let cursor = grid.cursor.point;
        let mode = self.term.mode();
        f.cursor = (offset == 0 && mode.contains(TermMode::SHOW_CURSOR))
            .then_some((cursor.column.0, cursor.line.0 as usize));
        self.term.reset_damage();
        self.prepared = true;
        self.frame.clone()
    }
}

pub(crate) struct Engine {
    screen: Mutex<Screen>,
}
impl Engine {
    pub fn new(cols: u16, rows: u16) -> Self {
        Self {
            screen: Mutex::new(Screen::new(grid_size(cols, rows))),
        }
    }

    pub fn advance(&self, id: &str, data: &str) {
        let start = Instant::now();
        let notify = if let Ok(mut screen) = self.screen.lock() {
            let Screen { parser, term, .. } = &mut *screen;
            if parser
                .sync_timeout()
                .sync_timeout()
                .is_some_and(|t| t <= Instant::now())
            {
                parser.stop_sync(term);
            }
            parser.advance(term, data.as_bytes());
            screen.invalidate()
        } else {
            false
        };
        crate::workspace::PARSE.record(start.elapsed());
        if notify {
            wake(id);
        }
    }

    pub fn resize(
        &self,
        id: &str,
        cols: u16,
        rows: u16,
        apply: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        let size = grid_size(cols, rows);
        // Keep the new SIGWINCH redraw from reaching a grid with the old
        // width. A failed ioctl leaves both the old grid and frame intact.
        let mut s = self
            .screen
            .lock()
            .map_err(|_| "terminal screen unavailable")?;
        apply()?;
        if s.size != size {
            s.term.resize(size);
            s.size = size;
            if s.invalidate() {
                drop(s);
                wake(id);
            }
        }
        Ok(())
    }

    // Run on a PTY thread at burst end. The UI can acquire an immutable
    // frame immediately, even for a terminal it has never presented.
    pub fn prepare(&self) {
        let _ = self.snapshot();
    }

    fn prepared(&self) -> Option<Arc<Frame>> {
        let s = self.screen.try_lock().ok()?;
        if s.parser.sync_timeout().sync_timeout().is_some() {
            return None;
        }
        s.prepared.then(|| s.frame.clone())
    }

    fn snapshot(&self) -> Option<(Arc<Frame>, Option<Instant>)> {
        // A busy grid must not hold up the other pane or a new selection.
        let mut s = self.screen.try_lock().ok()?;
        let Screen { term, parser, .. } = &mut *s;
        if parser
            .sync_timeout()
            .sync_timeout()
            .is_some_and(|t| t <= Instant::now())
        {
            parser.stop_sync(term);
            s.invalidate();
        }
        let deadline = s.parser.sync_timeout().sync_timeout();
        let frame = if s.prepared {
            s.frame.clone()
        } else {
            s.publish()
        };
        Some((frame, deadline))
    }

    // A shell may exit without sending the end of a synchronized update.
    // Finish it before snapshotting for an exited tab. No PTY input remains.
    pub(crate) fn final_history(&self) -> Option<Arc<History>> {
        let mut s = self.screen.lock().ok()?;
        if s.parser.sync_timeout().sync_timeout().is_some() {
            let Screen { term, parser, .. } = &mut *s;
            parser.stop_sync(term);
            s.invalidate();
        }
        Self::collect_history(&mut s, History::EXIT_BUDGET)
    }

    pub fn classify(&self) -> Option<crate::workspace::Classification> {
        let s = self.screen.lock().ok()?;
        let grid = s.term.grid();
        let end = s.size.1 as i32;
        let start = (end - 25).max(-(grid.history_size() as i32));
        Some(crate::workspace::classify((start..end).rev().map(|row| {
            let cells = &grid[Line(row)];
            let mut line = String::new();
            for col in 0..s.size.0 {
                let cell = &cells[Column(col)];
                if cell.flags.contains(Flags::HIDDEN) {
                    line.push(' ');
                } else if !cell.flags.contains(Flags::WIDE_CHAR_SPACER) {
                    line.push(cell.c);
                    if let Some(extra) = cell.zerowidth() {
                        line.extend(extra);
                    }
                }
            }
            line
        })))
    }

    // Extract rendered characters (no VT codes) in logical line order. Never
    // slice a multibyte character, expose hidden cells, or split a soft wrap.
    fn history(&self) -> Option<Arc<History>> {
        let mut s = self.screen.lock().ok()?;
        Self::collect_history(&mut s, usize::MAX)
    }

    fn collect_history(s: &mut Screen, limit: usize) -> Option<Arc<History>> {
        if let Some(text) = &s.history {
            return (text.bytes() <= limit).then(|| text.clone());
        }
        let grid = s.term.grid();
        let mut text = String::with_capacity((grid.history_size() + s.size.1) * 32);
        let mut wrapped = false;
        for row in -(grid.history_size() as i32)..s.size.1 as i32 {
            if !wrapped && !text.is_empty() {
                text.push('\n');
            }
            let line = &grid[Line(row)];
            wrapped = line[Column(s.size.0 - 1)].flags.contains(Flags::WRAPLINE);
            // Skip the unoccupied tail in one pass. Keep every cell on a
            // wrapped line, including trailing spaces and combining marks.
            let cells = &line[..];
            let end = if wrapped {
                cells.len()
            } else {
                cells
                    .iter()
                    .rposition(|cell| cell.c != ' ' || cell.zerowidth().is_some())
                    .map_or(0, |i| i + 1)
            };
            for cell in &cells[..end] {
                if cell
                    .flags
                    .intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER)
                {
                    continue;
                }
                if cell.flags.contains(Flags::HIDDEN) {
                    text.push(' ');
                } else {
                    text.push(cell.c);
                    if let Some(extra) = cell.zerowidth() {
                        text.extend(extra);
                    }
                }
            }
            if !wrapped {
                text.truncate(text.trim_end_matches(' ').len());
            }
            // An exited tab can still use xterm. Never keep a prefix-only
            // index or finish growing one too large for the exit cache.
            if text.len() > limit {
                return None;
            }
        }
        let cache = text.len() <= 512 * 1024;
        let history = Arc::new(History::new(text));
        if cache {
            s.history = Some(history.clone());
        }
        Some(history)
    }
}

fn grid_size(cols: u16, rows: u16) -> Size {
    Size(cols.clamp(2, 600) as usize, rows.clamp(1, 300) as usize)
}

// Fold once, outside the PTY lock. Most terminal output is ASCII, so
// the common case needs no per-character offset map or repeated scans.
#[derive(Debug)]
pub(crate) struct History {
    text: Box<str>,
    folded: OnceLock<Folded>,
}

impl PartialEq for History {
    fn eq(&self, other: &Self) -> bool {
        self.text == other.text
    }
}
impl Eq for History {}

#[derive(Debug)]
struct Folded {
    lower: Option<String>,
    same_offsets: bool,
}

impl History {
    pub(crate) const EXIT_BUDGET: usize = 8 * 1024 * 1024;

    fn new(text: String) -> Self {
        Self {
            text: text.into_boxed_str(),
            folded: OnceLock::new(),
        }
    }

    pub(crate) fn bytes(&self) -> usize {
        self.text.len()
    }

    fn search_index(&self) -> Folded {
        let ascii = self.text.is_ascii();
        let lower = if ascii && !self.text.as_bytes().iter().any(u8::is_ascii_uppercase) {
            None
        } else {
            Some(self.text.to_lowercase())
        };
        let same_offsets = ascii
            || self.text.chars().all(|ch| {
                ch.is_ascii()
                    || ch.to_lowercase().map(char::len_utf8).sum::<usize>() == ch.len_utf8()
            });
        Folded {
            lower,
            same_offsets,
        }
    }
}

fn snippet(history: &History, query: &str) -> Option<String> {
    let text = &history.text;
    let folded = history.folded.get_or_init(|| history.search_index());
    let i = folded.lower.as_deref().unwrap_or(text).rfind(query)?;
    let index = if folded.same_offsets {
        i
    } else {
        // Map a match inside an expanding case mapping back to the original
        // scalar. Never form a slice in the middle of a UTF-8 character.
        let mut offset = 0;
        text.char_indices()
            .find(|(_, ch)| {
                offset += ch.to_lowercase().map(char::len_utf8).sum::<usize>();
                offset > i
            })
            .map_or(text.len(), |(n, _)| n)
    };
    let start = text[..index]
        .char_indices()
        .rev()
        .nth(29)
        .map_or(0, |(n, _)| n);
    let mut result = String::new();
    if start > 0 {
        result.push('…');
    }
    let count = query.chars().count().min(160) + 60;
    let mut chars = text[start..].chars();
    result.extend(
        chars
            .by_ref()
            .take(count)
            .map(|c| if c.is_whitespace() { ' ' } else { c }),
    );
    if chars.next().is_some() {
        result.push('…');
    }
    Some(result)
}

#[tauri::command]
pub async fn search_terminal_history(
    webview: tauri::Webview,
    state: tauri::State<'_, AppState>,
    ids: Vec<String>,
    query: String,
) -> Result<HashMap<String, Option<String>>, String> {
    if webview.label() != "main" || ids.len() > 512 || query.is_empty() || query.len() > 1024 {
        return Err("Invalid history search".into());
    }
    use std::sync::atomic::{AtomicU64, Ordering};
    static QUERY: AtomicU64 = AtomicU64::new(0);
    let ticket = QUERY.fetch_add(1, Ordering::Relaxed) + 1;
    // A cold query can cover hundreds of thousands of rows. Use a
    // small, bounded share of the existing blocking pool. A superseding
    // query cancels all previous lanes at the next session boundary.
    let lanes = ids.len().div_ceil(12).clamp(1, 3);
    let mut groups = vec![Vec::new(); lanes];
    for (i, id) in ids.into_iter().enumerate() {
        groups[i % lanes].push(id);
    }
    let query = Arc::new(query.to_lowercase());
    let mut workers = Vec::with_capacity(lanes);
    for ids in groups {
        let state = state.inner().clone();
        let query = query.clone();
        workers.push(tauri::async_runtime::spawn_blocking(move || {
            let mut results = Vec::with_capacity(ids.len());
            for id in ids {
                if QUERY.load(Ordering::Relaxed) != ticket {
                    break;
                }
                let history = match state.terminal_engine(&id) {
                    Some(engine) => engine.history(),
                    None => crate::pty::exited_terminal_history(&id),
                };
                if let Some(history) = history {
                    results.push((id, snippet(&history, &query)));
                }
            }
            results
        }));
    }
    let mut matches = HashMap::new();
    for worker in workers {
        matches.extend(worker.await.map_err(|e| e.to_string())?);
    }
    Ok(matches)
}

#[derive(Default)]
struct Queue {
    visible: HashSet<String>,
    dirty: HashSet<String>,
    urgent: bool,
    done: bool,
}
impl Queue {
    fn take_ready(&mut self, now: Instant, next_frame: Instant) -> Option<HashSet<String>> {
        self.dirty.retain(|id| self.visible.contains(id));
        if self.dirty.is_empty() || (!self.urgent && now < next_frame) {
            return None;
        }
        self.urgent = false;
        Some(std::mem::take(&mut self.dirty))
    }
}
struct Mailbox {
    queue: Mutex<Queue>,
    signal: mpsc::SyncSender<()>,
}
// A worker can take a snapshot, then lose the queue lock to a quick
// switch away and back. The new subscription may already have installed
// a newer prepared grid. Never roll it back to the outstanding snapshot.
fn install_frame(frames: &mut HashMap<String, Arc<Frame>>, id: String, frame: Arc<Frame>) -> bool {
    use std::collections::hash_map::Entry;
    match frames.entry(id) {
        Entry::Occupied(mut entry) => {
            if entry.get().revision >= frame.revision {
                return false;
            }
            entry.insert(frame);
        }
        Entry::Vacant(entry) => {
            entry.insert(frame);
        }
    }
    true
}
static FEED: Mutex<Option<Arc<Mailbox>>> = Mutex::new(None);

pub fn wake(id: &str) {
    let owner = FEED.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(mail) = owner.as_ref() {
        let mut q = mail.queue.lock().unwrap_or_else(|e| e.into_inner());
        if q.visible.contains(id) && q.dirty.insert(id.to_owned()) {
            let _ = mail.signal.try_send(());
        }
    }
}

pub struct Runtime {
    state: Option<AppState>,
    mail: Arc<Mailbox>,
    frames: Arc<Mutex<HashMap<String, Arc<Frame>>>>,

    #[cfg(any(debug_assertions, test))]
    fixtures: Vec<Screen>,
}
impl Runtime {
    #[cfg(any(debug_assertions, test))]
    pub(super) fn fixture(cols: usize, rows: usize) -> Self {
        let mut frames = HashMap::new();
        let mut fixtures = Vec::new();
        for i in 0..16 {
            let mut screen = Screen::new(Size(cols, rows));
            for row in 0..rows - 1 {
                let text=format!("\x1b[32m{:02} ✓\x1b[0m  project/{:02}  compiling workspace package  \x1b[34m{row:02} ms\x1b[0m\r\n",row,i);
                if cols > 100 {
                    screen.parser.advance(&mut screen.term,b"INFO Processing changes to the current workspace and updating terminal display. ");
                }
                screen.parser.advance(&mut screen.term, text.as_bytes());
            }
            frames.insert(format!("pty{i}"), screen.publish());
            fixtures.push(screen);
        }
        Self {
            state: None,
            fixtures,
            frames: Arc::new(Mutex::new(frames)),

            mail: Arc::new(Mailbox {
                queue: Default::default(),
                signal: mpsc::sync_channel(1).0,
            }),
        }
    }

    #[cfg(debug_assertions)]
    pub(super) fn animate_fixture(&mut self, step: u32) {
        let mut frames = self.frames.lock().unwrap();
        for (i, s) in self.fixtures.iter_mut().enumerate() {
            let line=format!("\x1b[{};1H\x1b[32m{step:04} ✓\x1b[0m  project/{i:02}  compiling workspace package  \x1b[34m{} ms\x1b[0m",step as usize%(s.size.1-1)+1,step%100);
            s.parser.advance(&mut s.term, line.as_bytes());
            frames.insert(format!("pty{i}"), s.publish());
        }
    }

    pub fn new(app: AppHandle) -> Self {
        let (signal, tick) = mpsc::sync_channel(1);
        let mail = Arc::new(Mailbox {
            queue: Default::default(),
            signal,
        });
        *FEED.lock().unwrap() = Some(mail.clone());
        let frames = Arc::new(Mutex::new(HashMap::new()));
        let result = Self {
            state: Some(app.state::<AppState>().inner().clone()),
            #[cfg(any(debug_assertions, test))]
            fixtures: vec![],
            mail: mail.clone(),
            frames: frames.clone(),
        };
        let state = app.state::<AppState>().inner().clone();
        std::thread::spawn(move || {
            let mut deadlines = HashMap::<String, Instant>::new();
            let mut next_frame = Instant::now();
            loop {
                // Coalesce sustained updates without sleeping through a tab
                // switch. A new subscription interrupts the timed receive.
                let mut q = mail.queue.lock().unwrap();
                if q.done {
                    break;
                }
                let now = Instant::now();
                deadlines.retain(|id, t| {
                    if !q.visible.contains(id) {
                        return false;
                    }
                    if *t > now {
                        return true;
                    }
                    q.dirty.insert(id.clone());
                    false
                });
                let Some(dirty) = q.take_ready(now, next_frame) else {
                    let wake = deadlines
                        .values()
                        .copied()
                        .chain((!q.dirty.is_empty()).then_some(next_frame))
                        .min();
                    drop(q);
                    if let Some(t) = wake {
                        let _ = tick.recv_timeout(t.saturating_duration_since(Instant::now()));
                    } else if tick.recv().is_err() {
                        break;
                    }
                    continue;
                };
                drop(q);
                let mut changed = false;
                for id in dirty {
                    let Some(engine) = state.terminal_engine(&id) else {
                        continue;
                    };
                    let Some((frame, deadline)) = engine.snapshot() else {
                        // This parser is currently advancing. Keep the last
                        // complete grid and retry just this session.
                        if !engine.screen.is_poisoned() {
                            deadlines.insert(id, Instant::now() + Duration::from_millis(1));
                        }
                        continue;
                    };
                    if let Some(time) = deadline {
                        deadlines.insert(id.clone(), time);
                    } else {
                        deadlines.remove(&id);
                    }
                    // A subscription can change while the grid is publishing.
                    let q = mail.queue.lock().unwrap();
                    if !q.visible.contains(&id) {
                        continue;
                    }
                    changed |= install_frame(&mut frames.lock().unwrap(), id, frame);
                }
                if changed {
                    super::invalidate();
                    next_frame = Instant::now() + Duration::from_millis(6);
                }
            }
        });
        result
    }
    pub fn subscribe(&self, visible: HashSet<String>) {
        let mut q = self.mail.queue.lock().unwrap();
        if q.visible == visible {
            return;
        }
        let new = visible.difference(&q.visible).cloned().collect::<Vec<_>>();
        if let Some(state) = &self.state {
            let mut frames = self.frames.lock().unwrap();
            frames.retain(|id, _| visible.contains(id));
            for id in new {
                if let Some(frame) = state.try_terminal_engine(&id).and_then(|e| e.prepared()) {
                    frames.insert(id, frame);
                    crate::workspace::PREPARED.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                } else {
                    q.dirty.insert(id);
                    q.urgent = true;
                    crate::workspace::COLD.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                }
            }
        }
        q.visible = visible;
        let _ = self.mail.signal.try_send(());
    }
    pub fn frame(&self, id: &str) -> Option<Arc<Frame>> {
        self.frames.lock().ok()?.get(id).cloned()
    }
}
impl Drop for Runtime {
    fn drop(&mut self) {
        let mut feed = FEED.lock().unwrap();
        if feed.as_ref().is_some_and(|m| Arc::ptr_eq(m, &self.mail)) {
            *feed = None;
        }
        self.mail.queue.lock().unwrap().done = true;
        let _ = self.mail.signal.try_send(());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn agent_prompt_uses_rendered_screen_and_excludes_hidden_cells() {
        let engine = Engine::new(60, 6);
        engine.advance(
            "x",
            "confirm old input\r\x1b[KComplete\r\n\x1b[8mApprove secret?\x1b[0m",
        );
        let done = engine.classify().unwrap();
        assert!(!done.needs_input);
        assert_eq!(done.snippet.as_deref(), Some("Complete"));
        engine.advance("x", "\r\n\x1b[32mAllow this edit? [Y/n]\x1b[m");
        let prompt = engine.classify().unwrap();
        assert!(prompt.needs_input);
        assert_eq!(prompt.snippet.as_deref(), Some("Allow this edit? [Y/n]"));
    }

    #[test]
    fn combining_marks_change_retained_meshes_without_losing_or_unmasking_text() {
        let engine = Engine::new(80, 24);
        engine.advance("x", "e\u{301}");
        let first = engine.snapshot().unwrap().0;
        assert_eq!(first.copy(0, 0), "e\u{301}");
        engine.advance("x", "\u{308}");
        let next = engine.snapshot().unwrap().0;
        assert_ne!(first.blocks[0], next.blocks[0]);
        assert_eq!(next.copy(0, 0), "e\u{301}\u{308}");
        assert_eq!(first.copy(0, 0), "e\u{301}");
        engine.advance("x", "\r");
        let moved = engine.snapshot().unwrap().0;
        assert_eq!(moved.blocks, next.blocks);
        assert!(Arc::ptr_eq(&moved.lines[0], &next.lines[0]));
        engine.advance("x", "\r\x1b[8ma\u{301}\x1b[m");
        let hidden = engine.snapshot().unwrap().0;
        assert_eq!(hidden.copy(0, 0), "");
        assert!(hidden.clusters[0].is_none());
    }

    #[test]
    fn prepared_frames_expire_on_resize_and_output() {
        let engine = Engine::new(80, 24);
        engine.advance("x", "first");
        engine.prepare();
        let f = engine.prepared().unwrap();
        assert!(Arc::ptr_eq(&f, &engine.snapshot().unwrap().0));
        engine.advance("x", "!");
        assert!(engine.prepared().is_none());
        engine.prepare();
        assert_eq!(engine.prepared().unwrap().copy(0, 5), "first!");
        assert!(engine
            .resize("x", 120, 26, || Err("closed".into()))
            .is_err());
        assert_eq!(engine.prepared().unwrap().cols, 80);
        engine.resize("x", 120, 26, || Ok(())).unwrap();
        assert!(engine.prepared().is_none());
        engine.prepare();
        assert_eq!(engine.prepared().unwrap().cols, 120);
    }

    #[test]
    fn late_worker_cannot_replace_the_new_subscription_with_a_stale_frame() {
        let engine = Engine::new(80, 8);
        engine.advance("x", "old");
        let worker = engine.snapshot().unwrap().0;
        // The PTY finishes a burst while the project is in the background.
        engine.advance("x", "\rnew");
        engine.prepare();
        let current = engine.prepared().unwrap();
        let mut frames = HashMap::from([("x".into(), current.clone())]);
        assert!(!install_frame(&mut frames, "x".into(), worker));
        assert_eq!(frames["x"].copy(0, 2), "new");
        assert!(!install_frame(&mut frames, "x".into(), current.clone()));
        engine.advance("x", "\r");
        let cursor = engine.snapshot().unwrap().0;
        assert_eq!(current.blocks, cursor.blocks);
        assert!(install_frame(&mut frames, "x".into(), cursor));
        assert_eq!(frames["x"].cursor, Some((0, 0)));
        assert!(!install_frame(&mut frames, "x".into(), current));
    }

    #[test]
    fn one_wake_per_published_grid_preserves_every_intervening_update() {
        let mut screen = Screen::new(Size(80, 6));
        screen.parser.advance(&mut screen.term, b"start");
        assert!(!screen.invalidate()); // Cold subscriptions request their own frame.
        let first = screen.publish();
        screen.parser.advance(&mut screen.term, b"\r\n");
        assert!(screen.invalidate());
        // The worker has taken the dirty ID but hasn't read the grid yet.
        for _ in 0..50 {
            screen.parser.advance(&mut screen.term, b"x");
            assert!(!screen.invalidate());
        }
        screen.size = Size(100, 6);
        screen.term.resize(screen.size);
        assert!(!screen.invalidate());
        let second = screen.publish();
        assert_eq!(first.copy(0, 4), "start");
        assert_eq!(first.cols, 80);
        assert_eq!(second.cols, 100);
        assert_eq!(second.copy(100, 149), "x".repeat(50));
        screen.parser.advance(&mut screen.term, b"!");
        assert!(screen.invalidate());
        assert_eq!(screen.publish().copy(149, 150), "x!");
        assert_eq!(second.copy(149, 150), "x");
    }

    #[test]
    fn unchanged_row_blocks_retain_their_mesh() {
        let mut screen = Screen::new(Size(80, 24));
        let a = screen.publish();
        screen.parser.advance(&mut screen.term, b"changed");
        let b = screen.publish();
        assert_ne!(a.blocks[0], b.blocks[0]);
        assert_eq!(&a.blocks[1..], &b.blocks[1..]);
    }

    #[test]
    fn new_selection_interrupts_throttle_and_removes_hidden_work() {
        let mut q = Queue::default();
        q.dirty.extend(["old".to_owned(), "new".to_owned()]);
        q.visible.insert("new".to_owned());
        let now = Instant::now();
        let later = now + Duration::from_millis(6);
        assert!(q.take_ready(now, later).is_none());
        q.urgent = true;
        assert_eq!(q.take_ready(now, later).unwrap(), q.visible);
        assert!(!q.urgent);
        assert!(q.dirty.is_empty());
        let engine = Engine::new(80, 24);
        let busy = engine.screen.lock().unwrap();
        assert!(engine.snapshot().is_none());
        assert!(engine.prepared().is_none());
        drop(busy);
        assert!(engine.snapshot().is_some());
    }

    #[test]
    fn cursor_moves_keep_mesh_ids_and_immutable_row_snapshots() {
        let mut screen = Screen::new(Size(80, 24));
        screen.parser.advance(&mut screen.term, b"preserve");
        let a = screen.publish();
        screen.parser.advance(&mut screen.term, b"\x1b[19;16H");
        let b = screen.publish();
        assert_eq!(a.blocks, b.blocks);
        assert_ne!(a.cursor, b.cursor);
        assert!(a.lines.iter().zip(&b.lines).all(|(a, b)| Arc::ptr_eq(a, b)));
        screen
            .parser
            .advance(&mut screen.term, b"\x1b[1;1Hreplace!");
        let c = screen.publish();
        assert_eq!(a.copy(0, 7), "preserve");
        assert_eq!(c.copy(0, 7), "replace!");
        assert_ne!(b.blocks[0], c.blocks[0]);
    }

    #[test]
    fn incremental_grid_matches_full_redraw_after_vt_and_size_changes() {
        let mut s = Screen::new(Size(29, 13));
        let input = [
            "x",
            "word",
            "🚀",
            "界",
            "é",
            "e\u{301}",
            " \t",
            "\r\n",
            "\x1b[1A",
            "\x1b[1B",
            "\x1b[3C",
            "\x1b[3D",
            "\x1b[H",
            "\x1b[4;12H",
            "\x1b[1;31;48;5;4m",
            "\x1b[0m",
            "\x1b[8m",
            "\x1b[7m",
            "\x1b[1K",
            "\x1b[K",
            "\x1b[3P",
            "\x1b[2@",
            "\x1b[3X",
            "\x1b[2J",
            "\x1b[1L",
            "\x1b[1M",
            "\x1b[?25l",
            "\x1b[?25h",
            "\x1b[?1049h",
            "\x1b[?1049l",
            "\x1b[1S",
            "long line wrapping over the rightmost terminal column \r\n",
            "a",
            "🌐",
            "e\u{301}",
            "b",
            "C",
        ];
        let mut seed = 41_u32;
        for i in 0..5000 {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            if i % 97 == 0 {
                s.size = Size(8 + (seed % 33) as usize, 2 + (seed % 18) as usize);
                s.term.resize(s.size);
            }
            let part = input[(seed as usize >> 12) % input.len()];
            s.parser.advance(&mut s.term, part.as_bytes());
            let frame = s.publish();
            for y in 0..s.size.1 {
                let cells = &s.term.grid()[Line(y as i32)];
                assert_eq!(frame.lines[y].len(), s.size.0);
                assert_eq!(
                    frame.drawn[y] as usize,
                    frame.lines[y]
                        .iter()
                        .rposition(Glyph::drawn)
                        .map_or(0, |col| col + 1),
                    "step {i} {part:?} row {y}"
                );
                let mut clusters = frame.clusters[y].as_deref().unwrap_or_default().iter();
                for x in 0..s.size.0 {
                    assert!(
                        Glyph::new(&cells[Column(x)]) == frame.lines[y][x],
                        "step {i} {part:?} at {x},{y}"
                    );
                    if frame.lines[y][x].style & CLUSTER != 0 {
                        let mark = clusters.next().expect("missing retained combining marks");
                        assert_eq!(mark.column, x);
                        let cell = &cells[Column(x)];
                        assert!(
                            mark.text.chars().eq(std::iter::once(cell.c)
                                .chain(cell.zerowidth().unwrap().iter().copied())),
                            "step {i} {part:?} combining marks at {x},{y}"
                        );
                    }
                }
                assert!(clusters.next().is_none());
            }
        }
    }

    #[test]
    fn search_includes_final_synchronized_output_and_masks_hidden_cells() {
        let engine = Engine::new(72, 20);
        engine.advance(
            "finished",
            "first\x1b[?2026hfinished task\x1b[8msecret\x1b[0m",
        );
        let text = engine.final_history().unwrap();
        assert!(snippet(&text, "finished task").is_some());
        assert!(snippet(&text, "secret").is_none());
    }

    #[test]
    fn a_wide_glyph_wrapping_at_the_last_column_does_not_insert_a_search_space() {
        let engine = Engine::new(8, 4);
        engine.advance(
            "x",
            "1234567界 \\code e\u{301}\r\nleft\x1b[8msecret\x1b[0mright\r\ntail",
        );
        let text = engine.history().unwrap();
        assert!(
            text.text
                .contains("1234567界 \\code e\u{301}\nleft      right\ntail"),
            "{:?}",
            text.text
        );
    }

    #[test]
    fn oversized_exit_index_is_skipped_without_caching_a_partial_search() {
        let engine = Engine::new(8, 3);
        engine.advance("x", "header\r\nmiddle\r\nneedle");
        {
            let mut s = engine.screen.lock().unwrap();
            assert!(Engine::collect_history(&mut s, 9).is_none());
            assert!(s.history.is_none());
        }
        let full = engine.history().unwrap();
        assert_eq!(full.bytes(), "header\nmiddle\nneedle".len());
        assert!(snippet(&full, "needle").is_some());
        let mut s = engine.screen.lock().unwrap();
        assert!(Engine::collect_history(&mut s, 9).is_none());
        assert!(Arc::ptr_eq(
            &full,
            &Engine::collect_history(&mut s, full.bytes()).unwrap()
        ));
    }

    #[test]
    fn search_across_soft_wraps_and_unicode() {
        let engine = Engine::new(6, 3);
        engine.advance("x", "old\r\nhello World\r\n東京\r\n\x1b[8msecret\x1b[0m");
        let text = engine.history().unwrap();
        assert!(snippet(&text, "hello world")
            .unwrap()
            .contains("hello World"));
        assert!(Arc::ptr_eq(&text, &engine.history().unwrap()));
        engine.advance("x", "!");
        assert!(!Arc::ptr_eq(&text, &engine.history().unwrap()));
        assert!(snippet(&text, "東京").is_some());
        assert!(snippet(&text, "secret").is_none());
        assert!(snippet(&History::new("İİİ🚀abc".into()), "abc")
            .unwrap()
            .ends_with("abc"));
    }
    #[test]
    fn drawing_bounds_include_coloured_spaces_decorations_and_literal_theme_colours() {
        let engine = Engine::new(120, 25);
        engine.advance("x", "hi\x1b[38;2;221;226;235;48;2;13;16;21m \x1b[m");
        let a = engine.snapshot().unwrap().0;
        assert_eq!(a.drawn[0], 3);
        assert!(a.drawn[1..].iter().all(|&end| end == 0));
        assert_eq!(a.lines[0][0].fg, DEFAULT_FG);
        assert_eq!(a.lines[0][2].fg, 0xdde2eb);
        assert_eq!(a.lines[0][2].bg, 0x0d1015);
        engine.advance("x", "\x1b[1;100H\x1b[1;2;3;9;31m  \x1b[m");
        let b = engine.snapshot().unwrap().0;
        assert_eq!(b.drawn[0], 101);
        assert_eq!(b.lines[0][99].style, 1 | DIM | ITALIC | STRIKE);
        assert_eq!(b.lines[0][99].fg, 0xef2929);
        engine.advance("x", "\x1b[1;6H\x1b[K\x1b[4m   \x1b[m");
        assert_eq!(engine.snapshot().unwrap().0.drawn[0], 8);
        engine.advance("x", "\r\x1b[K");
        assert_eq!(engine.snapshot().unwrap().0.drawn[0], 0);
        assert_eq!(a.drawn[0], 3);
    }

    #[test]
    fn ansi_color_cursor_damage_and_copy() {
        let mut s = Screen::new(Size(80, 24));
        s.parser.advance(&mut s.term, b"\x1b[31mred\x1b[0m\r\nnext");
        let a = s.publish();
        assert_eq!(a.copy(0, 83), "red\nnext");
        assert_eq!(a.lines[0][0].fg, 0xcc0000);
        s.parser.advance(&mut s.term, b"!");
        let b = s.publish();
        assert!(Arc::ptr_eq(&a.lines[0], &b.lines[0]));
        assert_eq!(b.copy(80, 84), "next!");
        assert_eq!(b.cursor, Some((5, 1)));
    }
}
