//! Optional mirror of the authenticated ServerInit and server messages. The
//! relay never awaits this consumer. noVNC stays synchronized for immediate
//! handoff on unsupported encodings, backpressure or a driver failure.
mod tight;
mod zlib;
mod zrle;
use crate::workspace;
use std::collections::HashMap;
use std::io::{self, ErrorKind, Read};
use std::sync::{
    atomic::{AtomicBool, Ordering::Relaxed},
    mpsc, Arc, LazyLock, Mutex, Weak,
};
use tauri::{ipc::Channel, AppHandle};

type Result<T> = io::Result<T>;
type Tx = mpsc::SyncSender<Message>;
static STREAMS: LazyLock<Mutex<HashMap<String, Weak<Tx>>>> = LazyLock::new(Default::default);
const PAGE: usize = 64 * 1024;
type Fragments = Mutex<Vec<u8>>;
enum Message {
    Bytes(Vec<u8>),
    Fragments(Arc<Fragments>),
    Attach(Sink),
    Next,
}
struct Sink {
    session: String,
    live: Arc<AtomicBool>,
    visible: Arc<AtomicBool>,
    status: Channel<bool>,
    ready: bool,
}
impl Drop for Sink {
    fn drop(&mut self) {
        if self.live.swap(false, Relaxed) {
            let _ = self.status.send(false);
        }
    }
}
pub struct Subscription {
    live: Arc<AtomicBool>,
    visible: Arc<AtomicBool>,
    sender: Weak<Tx>,
}
impl Subscription {
    pub fn same(&self, token: &Arc<AtomicBool>) -> bool {
        Arc::ptr_eq(&self.live, token)
    }
    pub fn set_visible(&self, visible: bool) {
        if self.visible.swap(visible, Relaxed) != visible && visible {
            // A stationary desktop may never send another update after a pan.
            if let Some(tx) = self.sender.upgrade() {
                let _ = tx.try_send(Message::Next);
            }
        }
    }
}
impl Drop for Subscription {
    fn drop(&mut self) {
        self.live.store(false, Relaxed);
    }
}
pub fn subscribe(bridge: &str, session: String, status: Channel<bool>) -> Option<Subscription> {
    let tx = STREAMS.lock().ok()?.get(bridge)?.upgrade()?;
    let live = Arc::new(AtomicBool::new(true));
    let visible = Arc::new(AtomicBool::new(true));
    let sub = Subscription {
        live: live.clone(),
        visible: visible.clone(),
        sender: Arc::downgrade(&tx),
    };
    tx.try_send(Message::Attach(Sink {
        session,
        live,
        visible,
        status,
        ready: false,
    }))
    .ok()?;
    Some(sub)
}

pub struct Tap {
    tx: Option<Arc<Tx>>,
    tail: Weak<Fragments>,
}
impl Tap {
    pub fn start(app: AppHandle, id: String) -> Self {
        // At most 64 x 64 KiB of unread wire data, regardless of desktop size.
        let (send, recv) = mpsc::sync_channel(64);
        let send = Arc::new(send);
        let tx = Arc::downgrade(&send);
        STREAMS.lock().unwrap().insert(id.clone(), tx.clone());
        let key = id.clone();
        let worker = std::thread::Builder::new()
            .name("rfb-frame".into())
            .spawn(move || {
                let mut reader = Reader {
                    recv,
                    tx,
                    app,
                    bytes: io::Cursor::new(Vec::new()),
                    sink: None,
                    busy: Arc::default(),
                    desktop: Desktop::default(),
                };
                if let Err(e) = decode(&mut reader) {
                    if e.kind() != ErrorKind::UnexpectedEof {
                        workspace::VNC_FALLBACK.fetch_add(1, Relaxed);
                    }
                }
                STREAMS.lock().unwrap().remove(&id);
            });
        if worker.is_err() {
            STREAMS.lock().unwrap().remove(&key);
            return Self::new(None);
        }
        Self::new(Some(send))
    }
    fn new(tx: Option<Arc<Tx>>) -> Self {
        Self {
            tx,
            tail: Weak::new(),
        }
    }

    pub fn push(&mut self, data: &[u8]) {
        let Some(tx) = &self.tx else { return };
        for part in data.chunks(PAGE) {
            // TLS and tunnel reads can split one update into hundreds of
            // fragments. Hand off the first immediately. Append only while
            // the decoder hasn't claimed it, never wait on the relay path.
            if let Some(tail) = self.tail.upgrade() {
                if let Ok(mut b) = tail.try_lock() {
                    let length = b.len() + part.len();
                    if !b.is_empty() && length <= PAGE {
                        if length > b.capacity() {
                            let extra = length.next_power_of_two() - b.len();
                            b.reserve_exact(extra);
                        }
                        b.extend_from_slice(part);
                        continue;
                    }
                }
            }
            let msg = if part.len() < PAGE / 2 {
                let mut b = Vec::with_capacity(part.len().next_power_of_two());
                b.extend_from_slice(part);
                let fragments = Arc::new(Mutex::new(b));
                self.tail = Arc::downgrade(&fragments);
                Message::Fragments(fragments)
            } else {
                self.tail = Weak::new();
                Message::Bytes(part.to_vec())
            };
            if let Err(err) = tx.try_send(msg) {
                if matches!(err, mpsc::TrySendError::Full(_)) {
                    workspace::VNC_FALLBACK.fetch_add(1, Relaxed);
                }
                self.tx = None;
                return;
            }
        }
    }
}

fn claim(fragments: Arc<Fragments>) -> Vec<u8> {
    match Arc::try_unwrap(fragments) {
        Ok(b) => b.into_inner().unwrap(),
        Err(b) => std::mem::take(&mut *b.lock().unwrap()),
    }
}

struct Reader {
    recv: mpsc::Receiver<Message>,
    tx: Weak<Tx>,
    app: AppHandle,
    bytes: io::Cursor<Vec<u8>>,
    sink: Option<Sink>,
    busy: Arc<AtomicBool>,
    desktop: Desktop,
}
impl Read for Reader {
    fn read(&mut self, buf: &mut [u8]) -> Result<usize> {
        loop {
            let n = self.bytes.read(buf)?;
            if n > 0 || buf.is_empty() {
                return Ok(n);
            }
            // The completion or visibility wakeup can encounter a full
            // channel. Recheck before sleeping even after non-pixel messages.
            if self.desktop.committed && !self.desktop.dirty.is_empty() {
                self.flush()?;
            }
            match self.recv.recv() {
                Err(_) => return Ok(0),
                Ok(Message::Bytes(b)) => self.bytes = io::Cursor::new(b),
                Ok(Message::Fragments(b)) => self.bytes = io::Cursor::new(claim(b)),
                Ok(Message::Attach(s)) => {
                    if !s.live.load(Relaxed) {
                        continue;
                    }
                    self.sink = Some(s);
                    self.flush()?;
                }
                Ok(Message::Next) => self.flush()?,
            }
        }
    }
}
// A submitted batch owns the sole upload slot until Metal is finished
// reading it. Rejection, teardown and GPU completion release it identically.
struct UploadSlot {
    busy: Arc<AtomicBool>,
    tx: Weak<Tx>,
}

impl Drop for UploadSlot {
    fn drop(&mut self) {
        self.busy.store(false, Relaxed);
        if let Some(tx) = self.tx.upgrade() {
            let _ = tx.try_send(Message::Next);
        }
    }
}

impl Reader {
    // At most one in-flight upload. Dirty bounds accumulate on the worker
    // while AppKit is busy. Neither network I/O nor decoding locks the UI.
    fn flush(&mut self) -> Result<()> {
        if self.busy.load(Relaxed) || !self.desktop.committed {
            return Ok(());
        }
        let Some(s) = self.sink.as_mut() else {
            return Ok(());
        };
        if !s.live.load(Relaxed) {
            self.sink = None;
            return Ok(());
        }
        if s.ready && !s.visible.load(Relaxed) {
            return Ok(());
        }
        let mut dirty = std::mem::take(&mut self.desktop.dirty);
        if !s.ready {
            dirty.clear();
            dirty.push(self.desktop.full());
        }
        if dirty.is_empty() {
            return Ok(());
        }
        let width = self.desktop.w;
        let height = self.desktop.h;
        let mut patches = Vec::with_capacity(dirty.len());
        for [x, y, w, h] in dirty {
            let source = &self.desktop.pixels[(y * width + x) * 4..];
            let region = [x, y, w, h].map(|v| v as u32);
            let Some(upload) = crate::native_canvas::Upload::stage(region, source, width * 4)
            else {
                // Keep noVNC live and notify the renderer. Decoding can
                // continue in case a later subscription succeeds.
                workspace::VNC_FALLBACK.fetch_add(1, Relaxed);
                self.sink = None;
                return Ok(());
            };
            patches.push(upload);
        }
        let live = s.live.clone();
        let session = s.session.clone();
        let first = !s.ready;
        let status = s.status.clone();
        s.ready = true;
        self.busy.store(true, Relaxed);
        let slot = UploadSlot {
            busy: self.busy.clone(),
            tx: self.tx.clone(),
        };
        self.app
            .run_on_main_thread(move || {
                if live.load(Relaxed) {
                    let token = live.clone();
                    crate::native_canvas::stream_pixels(
                        &session,
                        &token,
                        width as u32,
                        height as u32,
                        &patches,
                        move |ok| {
                            // A Metal error may arrive after a new layout
                            // revision. Fail this specific subscription even
                            // if the old host failure event is now stale.
                            if !ok && live.swap(false, Relaxed) {
                                workspace::VNC_FALLBACK.fetch_add(1, Relaxed);
                                let _ = status.send(false);
                            } else if ok && first && live.load(Relaxed) {
                                let _ = status.send(true);
                            }
                            drop(slot);
                        },
                    );
                }
            })
            .map_err(|_| ErrorKind::BrokenPipe.into())
    }
}

type Area = [usize; 4];
fn invalid<T>() -> Result<T> {
    Err(ErrorKind::InvalidData.into())
}
fn bytes<const N: usize>(r: &mut impl Read) -> Result<[u8; N]> {
    let mut b = [0; N];
    r.read_exact(&mut b)?;
    Ok(b)
}
fn byte(r: &mut impl Read) -> Result<usize> {
    Ok(bytes::<1>(r)?[0] as usize)
}
fn short(r: &mut impl Read) -> Result<usize> {
    Ok(u16::from_be_bytes(bytes(r)?) as usize)
}
fn word(r: &mut impl Read) -> Result<u32> {
    Ok(u32::from_be_bytes(bytes(r)?))
}
fn skip(r: &mut impl Read, n: usize) -> Result<()> {
    if n > 16 * 1024 * 1024 {
        return invalid();
    }
    if io::copy(&mut r.take(n as u64), &mut io::sink())? != n as u64 {
        return Err(ErrorKind::UnexpectedEof.into());
    }
    Ok(())
}

#[derive(Default)]
struct Desktop {
    w: usize,
    h: usize,
    pixels: Vec<u8>,
    dirty: Vec<Area>,
    committed: bool,
}
impl Desktop {
    fn full(&self) -> Area {
        [0, 0, self.w, self.h]
    }
    fn init(&mut self, w: usize, h: usize) -> Result<()> {
        if w == 0 || h == 0 || w > 16384 || h > 16384 || w * h > 34_000_000 {
            return invalid();
        }
        if (self.w, self.h) == (w, h) {
            return Ok(());
        }
        // Match Display.resize: retain the common top-left pixels and
        // clear newly exposed rows/columns. Move rows in overlap-safe
        // order so a second full framebuffer is never needed.
        let len = w * h * 4;
        let old = self.w * 4;
        let stride = w * 4;
        let rows = h.min(self.h);
        if len > self.pixels.len() {
            self.pixels
                .try_reserve_exact(len - self.pixels.len())
                .map_err(|_| ErrorKind::OutOfMemory)?;
            self.pixels.resize(len, 0);
        }
        if stride > old {
            for y in (0..rows).rev() {
                self.pixels.copy_within(y * old..(y + 1) * old, y * stride);
                self.pixels[y * stride + old..(y + 1) * stride].fill(0);
            }
        } else if stride < old {
            for y in 1..rows {
                self.pixels
                    .copy_within(y * old..y * old + stride, y * stride);
            }
            self.pixels[rows * stride..len].fill(0);
        }
        self.pixels.truncate(len);
        if self.pixels.capacity() >= 2 * len {
            self.pixels.shrink_to_fit();
        }
        self.w = w;
        self.h = h;
        self.dirty.clear();
        self.dirty.push(self.full());
        Ok(())
    }

    // Keep distant cursor and terminal edits separate. Joining across a
    // dual-4K desktop would turn two tiny changes into a 66 MB transfer.
    fn damage(&mut self, [x, y, w, h]: Area) {
        let mut best = None;
        for (i, &[a, b, c, d]) in self.dirty.iter().enumerate() {
            let width = (x + w).max(a + c) - x.min(a);
            let height = (y + h).max(b + d) - y.min(b);
            let extra = (width * height).saturating_sub(w * h + c * d);
            if best.is_none_or(|(cost, _, _)| extra < cost) {
                best = Some((extra, i, [x.min(a), y.min(b), width, height]));
            }
        }
        if let Some((_, i, merged)) =
            best.filter(|(cost, _, _)| *cost <= 4096 || self.dirty.len() >= 8)
        {
            self.dirty[i] = merged;
        } else {
            self.dirty.push([x, y, w, h]);
        }
        // Bound staging space even for heavily overlapping rectangles.
        if self.dirty.iter().map(|r| r[2] * r[3]).sum::<usize>() > self.w * self.h {
            self.dirty.clear();
            self.dirty.push(self.full());
        }
    }
    #[cfg(test)]
    fn extract(&self, [x, y, w, h]: Area) -> Vec<u8> {
        let mut out = Vec::with_capacity(w * h * 4);
        for row in y..y + h {
            let i = (row * self.w + x) * 4;
            out.extend_from_slice(&self.pixels[i..i + w * 4]);
        }
        out
    }
    fn fill(&mut self, [x, y, w, h]: Area, color: [u8; 4]) {
        for row in y..y + h {
            let i = (row * self.w + x) * 4;
            self.pixels[i..i + w * 4].as_chunks_mut::<4>().0.fill(color);
        }
    }
    fn write(&mut self, r: &mut impl Read, [x, y, w, h]: Area) -> Result<()> {
        if x == 0 && w == self.w {
            return r.read_exact(&mut self.pixels[y * w * 4..(y + h) * w * 4]);
        }
        for row in y..y + h {
            let i = (row * self.w + x) * 4;
            r.read_exact(&mut self.pixels[i..i + w * 4])?;
        }
        Ok(())
    }
    fn copy(&mut self, [x, y, w, h]: Area, a: usize, b: usize) -> Result<()> {
        if a + w > self.w || b + h > self.h {
            return invalid();
        }
        if x == 0 && w == self.w {
            self.pixels
                .copy_within(b * w * 4..(b + h) * w * 4, y * w * 4);
            return Ok(());
        }
        for i in 0..h {
            let row = if y > b { h - i - 1 } else { i };
            let from = ((b + row) * self.w + a) * 4;
            self.pixels
                .copy_within(from..from + w * 4, ((y + row) * self.w + x) * 4);
        }
        Ok(())
    }
}

fn hextile(r: &mut impl Read, d: &mut Desktop, [x, y, w, h]: Area) -> Result<()> {
    let (mut bg, mut fg) = (None, None);
    for top in (y..y + h).step_by(16) {
        for left in (x..x + w).step_by(16) {
            let tile = [left, top, (x + w - left).min(16), (y + h - top).min(16)];
            let flags = byte(r)?;
            if flags > 31 {
                return invalid();
            }
            if flags & 1 != 0 {
                d.write(r, tile)?;
                continue;
            }
            if flags & 2 != 0 {
                bg = Some(bytes(r)?);
            }
            d.fill(tile, bg.ok_or(ErrorKind::InvalidData)?);
            if flags & 4 != 0 {
                fg = Some(bytes(r)?);
            }
            if flags & 8 == 0 {
                continue;
            }
            for _ in 0..byte(r)? {
                let color = if flags & 16 != 0 {
                    bytes(r)?
                } else {
                    fg.ok_or(ErrorKind::InvalidData)?
                };
                let pos = byte(r)?;
                let size = byte(r)?;
                let (a, b, c, e) = (pos >> 4, pos & 15, (size >> 4) + 1, (size & 15) + 1);
                if a + c > tile[2] || b + e > tile[3] {
                    return invalid();
                }
                d.fill([left + a, top + b, c, e], color);
            }
        }
    }
    Ok(())
}

#[derive(Default)]
struct Decoders {
    tight: tight::Streams,
    zrle: zrle::Decoder,
}

fn update(r: &mut impl Read, d: &mut Desktop, decoders: &mut Decoders) -> Result<()> {
    skip(r, 1)?;
    let count = short(r)?;
    let mut budget = 136_000_000usize;
    for _ in 0..count {
        let (x, y, w, h) = (short(r)?, short(r)?, short(r)?, short(r)?);
        let encoding = word(r)? as i32;
        match encoding {
            -224 => break,
            -258 => continue,
            -223 | -308 => {
                if encoding == -308 {
                    let n = byte(r)?;
                    skip(r, 3 + n * 16)?;
                    if x == 1 && y != 0 {
                        continue; // rejected SetDesktopSize
                    }
                }
                if (d.w, d.h) != (w, h) {
                    budget = budget.checked_sub(w * h).ok_or(ErrorKind::InvalidData)?;
                    d.init(w, h)?;
                }
                continue;
            }
            -307 => {
                let n = word(r)?;
                skip(r, n as usize)?;
                continue;
            }
            -239 => {
                skip(r, (w * 4 + w.div_ceil(8)) * h)?;
                continue;
            }
            _ => {}
        }
        if w == 0 || h == 0 || x + w > d.w || y + h > d.h {
            return invalid();
        }
        budget = budget.checked_sub(w * h).ok_or(ErrorKind::InvalidData)?;
        let area = [x, y, w, h];
        match encoding {
            0 => d.write(r, area)?,
            1 => d.copy(area, short(r)?, short(r)?)?,
            2 => {
                let n = word(r)?;
                if n > 1_000_000 {
                    return invalid();
                }
                d.fill(area, bytes(r)?);
                for _ in 0..n {
                    let color = bytes(r)?;
                    let (a, b, c, e) = (short(r)?, short(r)?, short(r)?, short(r)?);
                    if c == 0 || e == 0 || a + c > w || b + e > h {
                        return invalid();
                    }
                    budget = budget.checked_sub(c * e).ok_or(ErrorKind::InvalidData)?;
                    d.fill([x + a, y + b, c, e], color);
                }
            }
            5 => hextile(r, d, area)?,
            7 | -260 => decoders.tight.rect(r, d, area)?,
            16 => decoders.zrle.rect(r, d, area)?,
            _ => return invalid(),
        }
        d.committed = true;
        workspace::VNC_DECODED.fetch_add(1, Relaxed);
        d.damage(area);
    }
    Ok(())
}

fn decode(r: &mut Reader) -> Result<()> {
    // noVNC requests 32-bit little-endian RGBX (shifts 0,8,16).
    let (w, h) = (short(r)?, short(r)?);
    skip(r, 16)?;
    let n = word(r)? as usize;
    if n > 1048576 {
        return invalid();
    }
    let mut name = vec![0; n];
    r.read_exact(&mut name)?;
    if name.starts_with(b"Intel(r) AMT") {
        return invalid();
    }
    let mut desktop = Desktop::default();
    desktop.init(w, h)?;
    let mut decoders = Decoders::default();
    loop {
        match byte(r)? {
            0 => {
                std::mem::swap(&mut desktop, &mut r.desktop);
                update(r, &mut desktop, &mut decoders)?;
                std::mem::swap(&mut desktop, &mut r.desktop);
                r.flush()?;
            }
            1 => {
                skip(r, 3)?;
                let n = short(r)?;
                skip(r, n * 6)?;
            }
            2 | 150 => {}
            3 => {
                skip(r, 3)?;
                let n = (word(r)? as i32).unsigned_abs();
                skip(r, n as usize)?;
            }
            248 => {
                skip(r, 7)?;
                let n = byte(r)?;
                skip(r, n)?;
            }
            250 => skip(r, 3)?,
            _ => return invalid(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn rect(out: &mut Vec<u8>, area: [u16; 4], encoding: i32, data: &[u8]) {
        out.extend(area.into_iter().flat_map(u16::to_be_bytes));
        out.extend(encoding.to_be_bytes());
        out.extend(data);
    }
    struct Fragments<'a>(&'a [u8]);
    impl Read for Fragments<'_> {
        fn read(&mut self, buf: &mut [u8]) -> Result<usize> {
            let n = buf.len().min(1);
            self.0.read(&mut buf[..n])
        }
    }
    fn collect_wire(rx: mpsc::Receiver<Message>) -> Vec<u8> {
        let mut out = Vec::new();
        for msg in rx {
            let b = match msg {
                Message::Bytes(b) => b,
                Message::Fragments(f) => claim(f),
                _ => panic!("unexpected control message"),
            };
            assert!(!b.is_empty() && b.capacity() <= PAGE);
            out.extend(b);
        }
        out
    }

    #[test]
    fn fragmented_wire_is_immediate_ordered_and_bounded_by_bytes() {
        let (tx, rx) = mpsc::sync_channel(64);
        let mut tap = Tap::new(Some(Arc::new(tx)));
        tap.push(&[123]);
        let Message::Fragments(first) = rx.try_recv().unwrap() else {
            panic!()
        };
        assert_eq!(claim(first), [123]);
        let data: Vec<_> = (0..PAGE * 64).map(|x| (x % 251) as u8).collect();
        for part in data.chunks(64) {
            tap.push(part);
        }
        assert!(tap.tx.is_some());
        // Saturating the optional mirror cannot stall the WebSocket relay.
        tap.push(&[1]);
        assert!(tap.tx.is_none());
        assert_eq!(collect_wire(rx), data);
    }

    #[test]
    fn concurrent_fragment_handoff_never_appends_to_a_consumed_page() {
        let (tx, rx) = mpsc::sync_channel(64);
        let mut tap = Tap::new(Some(Arc::new(tx)));
        let collect = std::thread::spawn(move || collect_wire(rx));
        let input: Vec<u8> = (0..PAGE * 24).map(|x| (x % 241) as u8).collect();
        let mut bytes = &input[..];
        for size in [1, 13, PAGE, 4096, 32767, 83, 1, 200].into_iter().cycle() {
            if bytes.is_empty() {
                break;
            }
            let n = size.min(bytes.len());
            tap.push(&bytes[..n]);
            bytes = &bytes[n..];
        }
        assert!(tap.tx.is_some());
        drop(tap);
        assert_eq!(collect.join().unwrap(), input);
    }

    #[test]
    fn desktop_resize_preserves_origin_for_subsequent_copies_and_resets_damage() {
        let mut d = Desktop::default();
        d.init(91, 28).unwrap();
        let mut decoder = Decoders::default();
        for (i, (w, h)) in [(123, 19), (37, 61), (29, 11), (69, 110), (69, 160), (3, 5)]
            .into_iter()
            .enumerate()
        {
            for (i, byte) in d.pixels.iter_mut().enumerate() {
                *byte = (i % 251 + 1) as u8;
            }
            d.dirty.clear();
            d.damage([1, 1, 1, 1]);
            let (cols, rows) = (d.w.min(w), d.h.min(h));
            let original = d.extract([0, 0, cols, rows]);
            let mut msg = vec![0, 0, 2];
            let size = [0, 0, w as u16, h as u16];
            if i % 2 == 0 {
                rect(&mut msg, size, -223, &[]);
            } else {
                rect(&mut msg, size, -308, &[0; 4]);
            }
            rect(&mut msg, [1, 2, 1, 1], -308, &[0; 4]);
            update(&mut Fragments(&msg), &mut d, &mut decoder).unwrap();
            assert_eq!(d.full(), [0, 0, w, h]);
            assert_eq!(d.dirty, [d.full()]);
            assert_eq!(d.extract([0, 0, cols, rows]), original);
            assert!(d.extract([cols, 0, w - cols, rows]).iter().all(|b| *b == 0));
            assert!(d.extract([0, rows, w, h - rows]).iter().all(|b| *b == 0));
            d.copy([w - 1, h - 1, 1, 1], 0, 0).unwrap();
            assert_eq!(d.extract([w - 1, h - 1, 1, 1]), original[..4]);
        }
    }

    #[test]
    fn separate_distant_edits_and_bound_uploads() {
        let mut d = Desktop {
            w: 7680,
            h: 2160,
            ..Default::default()
        };
        d.damage([1, 1, 2, 2]);
        d.damage([7600, 2100, 3, 4]);
        assert_eq!(d.dirty.len(), 2);
        for i in 0..50 {
            d.damage([50 + i * 100, 200 + i * 34, 3, 4]);
        }
        assert!(d.dirty.len() <= 8);
    }

    #[test]
    fn fragmented_multi_display_frame_and_copyrect() {
        let mut d = Desktop::default();
        d.init(8, 4).unwrap();
        let mut msg = vec![0, 255, 255];
        let mut screens = vec![2, 0, 0, 0];
        screens.extend([0; 32]);
        rect(&mut msg, [0, 0, 8, 4], -308, &screens);
        rect(
            &mut msg,
            [0, 0, 4, 4],
            5,
            &[14, 10, 20, 30, 0, 90, 80, 70, 0, 1, 0x10, 0x12],
        );
        rect(&mut msg, [4, 0, 4, 4], 1, &[0, 0, 0, 0]);
        rect(&mut msg, [7, 3, 1, 1], 0, &[1, 2, 3, 0]);
        rect(&mut msg, [0, 0, 0, 0], -224, &[]);
        update(&mut Fragments(&msg), &mut d, &mut Default::default()).unwrap();
        assert_eq!(d.extract([4, 3, 1, 1]), [10, 20, 30, 0]);
        assert_eq!(d.extract([6, 1, 1, 1]), [90, 80, 70, 0]);
        assert_eq!(d.extract([7, 3, 1, 1]), [1, 2, 3, 0]);
        d.copy([4, 1, 4, 3], 4, 0).unwrap();
        assert_eq!(d.extract([5, 3, 1, 1]), [90, 80, 70, 0]);
    }

    #[test]
    fn tight_tiles_reuse_storage_without_leaking_prior_pixels_or_palette() {
        let mut d = Desktop::default();
        d.init(16, 5).unwrap();
        d.fill([0, 0, 16, 5], [42; 4]);
        let mut decoder = Decoders::default();
        let mut msg = vec![0, 0, 3];
        rect(
            &mut msg,
            [1, 0, 11, 2],
            7,
            &[0x40, 1, 1, 1, 2, 3, 4, 5, 6, 0x80, 0x20, 0x01, 0x80],
        );
        rect(
            &mut msg,
            [1, 2, 4, 1],
            7,
            &[0x40, 1, 2, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 2, 1, 0],
        );
        rect(&mut msg, [1, 3, 2, 1], 7, &[0, 9, 8, 7, 6, 5, 4]);
        update(&mut Fragments(&msg), &mut d, &mut decoder).unwrap();
        for row in 0..2 {
            for col in 0..11 {
                let bit = if row == 0 {
                    col == 0 || col == 10
                } else {
                    col == 7 || col == 8
                };
                let color = if bit { [4, 5, 6, 255] } else { [1, 2, 3, 255] };
                assert_eq!(d.extract([col + 1, row, 1, 1]), color);
            }
            assert_eq!(d.extract([12, row, 1, 1]), [42; 4]);
        }
        assert_eq!(d.extract([2, 2, 1, 1]), [7, 8, 9, 255]);
        assert_eq!(d.extract([1, 3, 2, 1]), [9, 8, 7, 0, 6, 5, 4, 0]);
        let mut invalid = vec![0, 0, 1];
        rect(
            &mut invalid,
            [0, 0, 1, 1],
            7,
            &[0x40, 1, 2, 1, 2, 3, 4, 5, 6, 7, 8, 9, 3],
        );
        assert!(update(&mut Fragments(&invalid), &mut d, &mut decoder).is_err());
    }

    #[test]
    fn whole_width_updates_and_overlapping_scrolls_preserve_complete_rows() {
        let mut d = Desktop::default();
        d.init(37, 24).unwrap();
        let area = d.full();
        let input: Vec<u8> = (0..d.pixels.len()).map(|i| (i % 251) as u8).collect();
        d.write(&mut Fragments(&input), area).unwrap();
        assert_eq!(d.pixels, input);
        for (src, dst) in [(0, 2), (3, 0), (1, 1)] {
            let before = d.extract([0, src, 37, 20]);
            d.copy([0, dst, 37, 20], 0, src).unwrap();
            assert_eq!(d.extract([0, dst, 37, 20]), before);
        }
    }

    #[test]
    fn tight_palette_fill_and_zlib_stream() {
        let mut d = Desktop::default();
        d.init(4, 4).unwrap();
        let mut msg = vec![0, 0, 4];
        rect(&mut msg, [0, 0, 4, 1], 7, &[0x80, 1, 2, 3]);
        rect(
            &mut msg,
            [0, 1, 4, 1],
            7,
            &[0x40, 1, 1, 0, 0, 0, 1, 2, 3, 0x50],
        );
        // Two consecutive Z_SYNC_FLUSH blocks using the same stream.
        rect(
            &mut msg,
            [0, 2, 4, 1],
            7,
            &[
                1, 14, 120, 156, 226, 228, 96, 231, 132, 33, 0, 0, 0, 0, 255, 255,
            ],
        );
        rect(
            &mut msg,
            [0, 3, 4, 1],
            7,
            &[0, 8, 66, 70, 0, 0, 0, 0, 255, 255],
        );
        update(&mut Fragments(&msg), &mut d, &mut Default::default()).unwrap();
        assert_eq!(d.extract([1, 0, 1, 2]), [1, 2, 3, 255, 1, 2, 3, 255]);
        assert_eq!(d.extract([0, 2, 1, 2]), [9, 8, 7, 0, 9, 8, 7, 0]);
    }
    #[test]
    fn zrle_continues_across_rectangles_and_other_encodings() {
        let mut d = Desktop::default();
        d.init(6, 2).unwrap();
        // Two Z_SYNC_FLUSH rectangles. The second refers to RGB triples
        // in the first via a DEFLATE back-reference.
        let mut msg = vec![0, 0, 3];
        rect(
            &mut msg,
            [0, 0, 3, 1],
            16,
            &[
                0, 0, 0, 18, 120, 94, 98, 96, 229, 96, 231, 228, 226, 150, 51, 138, 2, 0, 0, 0,
                255, 255,
            ],
        );
        rect(&mut msg, [0, 1, 3, 1], 7, &[0x8f, 4, 5, 6]);
        rect(
            &mut msg,
            [3, 1, 3, 1],
            16,
            &[0, 0, 0, 9, 98, 128, 179, 0, 0, 0, 0, 255, 255],
        );
        update(&mut Fragments(&msg), &mut d, &mut Default::default()).unwrap();
        assert_eq!(
            d.extract([0, 0, 3, 1]),
            [5, 8, 7, 255, 9, 10, 11, 255, 30, 50, 90, 255]
        );
        assert_eq!(d.extract([0, 0, 3, 1]), d.extract([3, 1, 3, 1]));
        assert_eq!(d.extract([2, 1, 1, 1]), [4, 5, 6, 255]);
    }

    #[test]
    fn reject_invalid_or_unsupported_frames() {
        let mut d = Desktop::default();
        assert!(d.init(65535, 65535).is_err());
        d.init(100, 50).unwrap();
        for (enc, data) in [
            (0, &[1u8, 2][..]),
            (1, &[0, 100, 0, 0]),
            (5, &[14, 0, 0, 0, 0, 0, 0, 0, 0, 1, 255, 255]),
            (7, &[0x90, 1, 0]),
            (999, &[]),
        ] {
            let mut msg = vec![0, 0, 1];
            rect(&mut msg, [0, 0, 2, 2], enc, data);
            assert!(update(&mut Fragments(&msg), &mut d, &mut Default::default()).is_err());
        }
    }
}
