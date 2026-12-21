//! Presentation-time index. The decoder owns the samples themselves.
//! A time step is an adjacent display timestamp, not 1 / average fps.
//! Movie metadata at EOF can be read by jumping over mdat in one seek.
use super::{Session, PAGE};

const MAX_SAMPLES: usize = 2_000_000;
const MAX_HINTS: usize = 131_072;
const MAX_MOVIE: u64 = 32 * 1024 * 1024;
static INDEXERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

pub(super) struct Index {
    times: Times,
    end: f64,
    sync: Vec<(f64, u64)>,
    ordered: bool,
    ends: Vec<(f64, u64)>,
}

enum Times {
    Steady { start: f64, step: f64, count: usize },
    Variable(Vec<f64>),
}

impl Index {
    pub async fn load(stream: &Session) -> Option<Self> {
        let asset = &stream.asset;
        if !matches!(asset.format.ext, "mp4" | "mov" | "m4v" | "3gp") {
            return None;
        }
        let _slot = INDEXERS.acquire().await.ok()?;
        let moov = movie_box(stream).await?;
        stream.check().ok()?;
        let size = asset.bytes.size;
        tauri::async_runtime::spawn_blocking(move || movie(&moov, size))
            .await
            .ok()?
    }

    pub fn sync_offset(&self, time: f64) -> Option<u64> {
        let at = self.sync.partition_point(|(pts, _)| *pts <= time + 1e-8);
        self.sync
            .get(at.saturating_sub(1))
            .map(|(_, offset)| *offset)
    }

    /// A preview has to decode forwards from the preceding sync sample
    /// even while the user is dragging backwards. Only forecast nearby
    /// forward motion. A jump to a new scene gets just its prerequisites.
    pub fn preview_pages(&self, time: f64, delta: f64) -> Option<(u64, u64, u64)> {
        if !self.ordered {
            return None;
        }
        let first = self.sync_offset(time)? / PAGE;
        // Refill in batches. Refilling the full forecast with every small
        // motion would launch one new SSH operation for each new page.
        let forecast = if delta > 0. && delta < 0.7 {
            (delta * 6.).min(1.0)
        } else {
            0.
        };
        let until = |t| {
            let at = self.ends.partition_point(|(pts, _)| *pts <= t + 1e-8);
            self.ends.get(at.checked_sub(1)?).map(|p| p.1)
        };
        let need = until(time + forecast * 0.28)?;
        let end = until(time + forecast)?;
        (need > first).then_some((first, need, end))
    }

    // Bound a healthy decoder's lead by actual interleaved media offsets.
    // Never pace headers, trailers, jumps, reordered edits or an unknown
    // layout. Allow at least a full second and the rest of the current GOP.
    pub fn horizon(&self, time: f64, rate: f64) -> u64 {
        if !self.ordered {
            return 0;
        }
        let at = self
            .sync
            .partition_point(|(pts, _)| *pts < time + rate.max(1.) * 1.15);
        self.sync
            .get(at)
            .map_or(0, |(_, offset)| offset.div_ceil(super::PAGE))
    }

    pub fn before_last_sync(&self, offset: u64) -> bool {
        self.sync.last().is_some_and(|(_, last)| offset < *last)
    }

    // Only highlight complete, locally resident keyframe spans. Byte
    // fractions and clock fractions are unrelated for variable bitrates.
    pub fn buffered(&self, ranges: &[[u64; 2]], size: u64) -> Vec<[f64; 2]> {
        let mut out: Vec<[f64; 2]> = Vec::new();
        if self.sync.len() > 100_000 {
            return out;
        }
        for (i, &(t, offset)) in self.sync.iter().enumerate() {
            let (next, limit) = self.sync.get(i + 1).copied().unwrap_or((self.end, size));
            let p = ranges.partition_point(|r| r[1] <= offset);
            if limit <= offset || ranges.get(p).is_none_or(|r| r[0] > offset || r[1] < limit) {
                continue;
            }
            let full = out.len() >= 128;
            match out.last_mut() {
                Some(pair) if pair[1] == t => pair[1] = next,
                _ if full => break,
                _ => out.push([t, next]),
            }
        }
        out
    }

    pub(super) fn new(times: Vec<f64>, end: f64, sync: Vec<(f64, u64)>) -> Option<Self> {
        let start = *times.first()?;
        let count = times.len();
        let step = times.get(1).copied().unwrap_or(end) - start;
        if !(step > 0. && start >= 0. && *times.last()? < end) {
            return None;
        }
        // The last presentation interval ends at the edit boundary. A
        // held final frame is variable-rate too, allowing movie-timescale
        // rounding (typically 1 ms) when that boundary is quantized.
        let times = if (end - (start + count as f64 * step)).abs() <= 0.001_f64.min(step * 0.1)
            && times
                .iter()
                .enumerate()
                .all(|(i, &t)| (t - (start + i as f64 * step)).abs() < 1e-8)
        {
            Times::Steady { start, step, count }
        } else {
            Times::Variable(times)
        };
        let ordered = sync.windows(2).all(|pair| pair[0].1 < pair[1].1);
        Some(Self {
            times,
            end,
            sync,
            ordered,
            ends: Vec::new(),
        })
    }

    pub fn count(&self) -> usize {
        match &self.times {
            Times::Steady { count, .. } => *count,
            Times::Variable(times) => times.len(),
        }
    }

    pub fn fps(&self) -> Option<f64> {
        match self.times {
            Times::Steady { step, count, .. } if count > 1 => Some(1. / step),
            _ => None,
        }
    }

    pub fn at(&self, n: usize) -> f64 {
        match &self.times {
            Times::Steady { start, step, count } if n < *count => start + n as f64 * step,
            Times::Variable(times) => times.get(n).copied().unwrap_or(self.end),
            _ => self.end,
        }
    }

    pub fn frame(&self, t: f64) -> usize {
        // Decoder timestamps may have been rounded to the closest microsecond.
        let t = t + 0.0000006;
        match &self.times {
            Times::Steady { start, step, count } => {
                (((t - start) / step).floor() as usize).min(count - 1)
            }
            Times::Variable(times) => times.partition_point(|p| *p <= t).saturating_sub(1),
        }
    }

    pub fn visible(&self, t: f64, duration: f64) -> Option<usize> {
        // Audio priming can leave a sub-frame gap at either end.
        let tolerance = (self.at(1) - self.at(0)).clamp(0.002, 0.050);
        ((t >= self.at(0) || self.at(0) <= tolerance)
            && (t < self.end || duration - self.end <= tolerance))
            .then(|| self.frame(t))
    }
}

fn u32_at(b: &[u8], i: usize) -> Option<u32> {
    Some(u32::from_be_bytes(b.get(i..i + 4)?.try_into().ok()?))
}
fn u64_at(b: &[u8], i: usize) -> Option<u64> {
    Some(u64::from_be_bytes(b.get(i..i + 8)?.try_into().ok()?))
}

fn header(b: &[u8], remaining: u64) -> Option<(u64, u64)> {
    if remaining < 8 {
        return None;
    }
    let (n, offset) = match u32_at(b, 0)? {
        0 => (remaining, 8),
        1 => (u64_at(b, 8)?, 16),
        size => (size as u64, 8),
    };
    (n >= offset && n <= remaining).then_some((n, offset))
}

async fn movie_box(stream: &Session) -> Option<Vec<u8>> {
    let source = &stream.asset.bytes;
    let mut at = 0;
    for _ in 0..64 {
        stream.check().ok()?;
        let remaining = source.size - at;
        if remaining < 8 {
            break;
        }
        let bytes = source.read(at, 16.min(remaining) as usize, 1).await.ok()?;
        let (length, offset) = header(&bytes, remaining)?;
        if &bytes[4..8] == b"moov" {
            if length > MAX_MOVIE {
                return None;
            }
            let mut cursor = at + offset;
            let mut bytes = Vec::with_capacity((length - offset) as usize);
            while cursor < at + length {
                stream.check().ok()?;
                let count = (at + length - cursor).min(super::MAX_BATCH * PAGE - cursor % PAGE);
                bytes.extend(source.read(cursor, count as usize, 1).await.ok()?);
                cursor += count;
            }
            return Some(bytes);
        }
        at += length;
    }
    None
}

fn boxes(mut b: &[u8]) -> impl Iterator<Item = (&[u8], &[u8])> {
    std::iter::from_fn(move || {
        let (end, at) = header(b, b.len() as u64)?;
        let item = (&b[4..8], &b[at as usize..end as usize]);
        b = &b[end as usize..];
        Some(item)
    })
    .take(65_536)
}

fn find<'a>(b: &'a [u8], name: &[u8; 4]) -> Option<&'a [u8]> {
    boxes(b)
        .find(|(kind, _)| *kind == name)
        .map(|(_, data)| data)
}

fn scale(b: &[u8]) -> Option<f64> {
    let value = u32_at(
        b,
        match b.first()? {
            0 => 12,
            1 => 20,
            _ => return None,
        },
    )?;
    (value > 0).then_some(value as f64)
}

fn table(b: &[u8], stride: usize) -> Option<std::slice::ChunksExact<'_, u8>> {
    let count = u32_at(b, 4)? as usize;
    if count > MAX_SAMPLES {
        return None;
    }
    Some(b.get(8..8 + count * stride)?.chunks_exact(stride))
}

#[derive(Default)]
struct Anchors {
    sync: Vec<(i64, u64)>,
    ends: Vec<(i64, u64)>,
}

// The sample-to-chunk table is in decode order. Multiple sync samples can
// share a chunk. Retain the earliest presentation needing each new page,
// including B frames whose references precede them in the bitstream.
fn anchors(stbl: &[u8], pts: &[i64], size: u64) -> Option<Anchors> {
    let mut keys = vec![];
    if let Some(sync) = find(stbl, b"stss") {
        for row in table(sync, 4)? {
            let sample = u32_at(row, 0)?.checked_sub(1)? as usize;
            if sample >= pts.len() || keys.last().is_some_and(|&n| sample <= n) {
                return None;
            }
            keys.push(sample);
        }
    }
    let mut runs = table(find(stbl, b"stsc")?, 12)?.peekable();
    let (b, stride) = if let Some(b) = find(stbl, b"stco") {
        (b, 4)
    } else {
        (find(stbl, b"co64")?, 8)
    };
    let sizes = find(stbl, b"stsz").filter(|s| u32_at(s, 8) == Some(pts.len() as u32));
    let fixed = sizes.and_then(|s| u32_at(s, 4)).unwrap_or_default();
    let mut out = Anchors::default();
    let mut per = 0;
    let mut sample = 0;
    let mut next = 0;
    for (i, p) in table(b, stride)?.enumerate() {
        if let Some(row) = runs.peek() {
            if u32_at(row, 0)? as usize == i + 1 {
                per = u32_at(row, 4)? as usize;
                runs.next();
            }
        }
        if per == 0 || sample + per > pts.len() {
            return None;
        }
        let offset = if stride == 8 {
            u64_at(p, 0)?
        } else {
            u32_at(p, 0)? as u64
        };
        if offset >= size {
            return None;
        }
        let mut start = offset;
        for &time in &pts[sample..sample + per] {
            if keys.is_empty() || keys.get(next) == Some(&sample) {
                if out
                    .sync
                    .last()
                    .is_none_or(|&(_, o)| o / PAGE != start / PAGE)
                {
                    if out.sync.len() >= MAX_HINTS {
                        return None;
                    }
                    out.sync.push((time, start));
                }
                next += 1;
            }
            if let Some(sizes) = sizes {
                let bytes = if fixed == 0 {
                    u32_at(sizes, 12 + 4 * sample)?
                } else {
                    fixed
                };
                start = start.checked_add(bytes as u64).filter(|v| *v <= size)?;
                let end = start.div_ceil(PAGE);
                let room = out.ends.len() < MAX_HINTS;
                match out.ends.last_mut() {
                    Some((earliest, page)) if *page == end => *earliest = (*earliest).min(time),
                    _ if room => out.ends.push((time, end)),
                    _ => {}
                }
            }
            sample += 1;
        }
    }
    if sample != pts.len() || runs.next().is_some() {
        return None;
    }
    if out.ends.len() >= MAX_HINTS || out.ends.windows(2).any(|p| p[0].1 >= p[1].1) {
        out.ends.clear();
    }
    Some(out)
}

fn timestamps(stbl: &[u8]) -> Option<(Vec<i64>, i64)> {
    let stts = find(stbl, b"stts")?;
    let mut times = Vec::new();
    let mut tick = 0i64;
    for row in table(stts, 8)? {
        let n = u32_at(row, 0)? as usize;
        let delta = i64::from(u32_at(row, 4)?);
        if n > MAX_SAMPLES - times.len() {
            return None;
        }
        for _ in 0..n {
            times.push(tick);
            tick += delta;
        }
    }
    if times.is_empty() || tick == 0 {
        return None;
    }
    if let Some(ctts) = find(stbl, b"ctts") {
        let version = *ctts.first()?;
        let mut i = 0;
        for row in table(ctts, 8)? {
            let n = u32_at(row, 0)? as usize;
            let raw = u32_at(row, 4)?;
            let dt = match version {
                0 => raw as i64,
                1 => (raw as i32) as i64,
                _ => return None,
            };
            for t in times.get_mut(i..i + n)? {
                *t += dt;
            }
            i += n;
        }
        if i != times.len() {
            return None;
        }
    }
    Some((times, tick))
}

struct Edit {
    time: f64,
    origin: i64,
    duration: f64,
}

fn edits(trak: &[u8], movie_scale: f64, media_scale: f64, total: i64) -> Option<Vec<Edit>> {
    let full = || Edit {
        time: 0.,
        origin: 0,
        duration: total as f64 / media_scale,
    };
    let Some(list) = find(trak, b"edts").and_then(|b| find(b, b"elst")) else {
        return Some(vec![full()]);
    };
    let wide = match list.first()? {
        0 => false,
        1 => true,
        _ => return None,
    };
    let rows = table(list, if wide { 20 } else { 12 })?;
    if rows.len() > 512 {
        return None;
    }
    let mut edits = Vec::new();
    let mut time = 0.;
    for row in rows {
        let (duration, start) = if wide {
            (u64_at(row, 0)?, u64_at(row, 8)? as i64)
        } else {
            (u32_at(row, 0)? as u64, (u32_at(row, 4)? as i32) as i64)
        };
        let duration = if duration == 0 {
            total as f64 / media_scale
        } else {
            duration as f64 / movie_scale
        };
        if start != -1 {
            if u32_at(row, row.len() - 4)? != 65536 {
                return None;
            }
            edits.push(Edit {
                time,
                origin: start,
                duration,
            });
        }
        time += duration;
    }
    if edits.is_empty() {
        edits.push(full());
    }
    Some(edits)
}

fn movie(moov: &[u8], size: u64) -> Option<Index> {
    let movie_scale = scale(find(moov, b"mvhd")?)?;
    let (trak, mdia) = boxes(moov)
        .filter(|(k, _)| *k == b"trak")
        .find_map(|(_, trak)| {
            let mdia = find(trak, b"mdia")?;
            (find(mdia, b"hdlr")?.get(8..12)? == b"vide").then_some((trak, mdia))
        })?;
    let hz = scale(find(mdia, b"mdhd")?)?;
    let stbl = find(find(mdia, b"minf")?, b"stbl")?;
    let (mut pts, total) = timestamps(stbl)?;
    let Anchors {
        sync: mut keys,
        mut ends,
    } = anchors(stbl, &pts, size).unwrap_or_default();
    pts.sort_unstable();
    keys.sort_unstable();
    ends.sort_unstable();
    let mut last = 0;
    ends.retain(|&(_, limit)| {
        if limit <= last {
            return false;
        }
        last = limit;
        true
    });
    let mut times = Vec::with_capacity(pts.len());
    let mut end = 0.;
    let mut sync = Vec::new();
    let mut pages = Vec::new();
    for edit in edits(trak, movie_scale, hz, total)? {
        let at = |p: i64| edit.time + (p as f64 - edit.origin as f64) / hz;
        end = edit.time + edit.duration;
        // An edit can start inside a held frame or between sync samples.
        let first = pts.partition_point(|p| *p <= edit.origin).saturating_sub(1);
        for &p in &pts[first..] {
            let time = at(p).max(edit.time);
            if time >= end - 1e-10 {
                break;
            }
            if times.len() >= MAX_SAMPLES {
                return None;
            }
            if times.last() != Some(&time) {
                times.push(time);
            }
        }
        let first = keys
            .partition_point(|(p, _)| *p <= edit.origin)
            .saturating_sub(1);
        for &(p, offset) in &keys[first..] {
            let time = at(p).max(edit.time);
            if time >= end {
                break;
            }
            if sync.len() >= MAX_HINTS {
                return None;
            }
            sync.push((time, offset));
        }
        let first = ends
            .partition_point(|(p, _)| *p <= edit.origin)
            .saturating_sub(1);
        for &(p, limit) in &ends[first..] {
            let time = at(p).max(edit.time);
            if time >= end || pages.len() >= MAX_HINTS {
                break;
            }
            pages.push((time, limit));
        }
    }
    let mut index = Index::new(times, end, sync)?;
    if pages.len() < MAX_HINTS {
        index.ends = pages;
    }
    Some(index)
}
