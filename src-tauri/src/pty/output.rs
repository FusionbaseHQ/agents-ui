//! Flow control for one PTY and one renderer generation. The emitter is the
//! only producer. A slow parser can put *its* reader to sleep, never the main
//! thread, the native screen lock or the session registry.
use super::{PtyReplayChunk, RENDERER_DELIVERY};
use crate::workspace;
use serde::Deserialize;
use std::collections::VecDeque;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub(super) const VERSION: u8 = 1;
const WINDOW_BYTES: usize = 256 * 1024;
const WINDOW_PACKETS: usize = 256;
const DIRECT_PACKETS: usize = 16;
const BATCH_BYTES: usize = 512 * 1024;
const RETRY_DELAY: Duration = Duration::from_secs(2);

#[derive(Default)]
pub(super) struct Stream {
    state: Mutex<Pending>,
    space: Condvar,
    last: OnceLock<u64>,
}

#[derive(Default)]
struct Pending {
    chunks: VecDeque<(PtyReplayChunk, bool)>,
    bytes: usize,
    announced: bool,
    closed: bool,
    awaiting_adoption: bool,
}

impl Pending {
    fn full(&self) -> bool {
        self.bytes >= WINDOW_BYTES || self.chunks.len() >= WINDOW_PACKETS
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Action {
    Direct,
    Notify,
    Queued,
    Closed,
}

// A quiet prompt may be the last packet before display sleep. A lost
// notification must not require another keystroke or a full queue to recover.
// Share the emitter's idle wait, then park indefinitely as soon as credited.
#[derive(Default)]
pub(super) struct Retry(Option<(Arc<Stream>, Instant)>);

impl Retry {
    pub(super) fn track(&mut self, stream: &Arc<Stream>) {
        self.0 = Some((stream.clone(), Instant::now() + RETRY_DELAY));
    }

    pub(super) fn deadline(&mut self, now: Instant, notify: impl FnOnce()) -> Option<Instant> {
        let (stream, deadline) = self.0.as_mut()?;
        if *deadline <= now {
            if stream
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .chunks
                .is_empty()
            {
                self.0 = None;
                return None;
            }
            *deadline = now + RETRY_DELAY;
            notify();
        }
        Some(*deadline)
    }
}

#[derive(Default)]
struct Page {
    chunks: Vec<(PtyReplayChunk, bool)>,
    wire_bytes: usize,
    records: u32,
    more: bool,
}

impl Stream {
    // A replacement renderer can page in the existing replay before the
    // first post-handshake byte, using the same ordered reader and credits.
    // Packet strings remain shared with the native replay ring.
    pub(super) fn with_replay(replay: Vec<PtyReplayChunk>) -> Self {
        let state = Pending {
            announced: !replay.is_empty(),
            bytes: replay.iter().map(PtyReplayChunk::bytes).sum(),
            chunks: replay.into_iter().map(|chunk| (chunk, false)).collect(),
            closed: false,
            awaiting_adoption: true,
        };
        Self {
            state: Mutex::new(state),
            space: Condvar::new(),
            last: OnceLock::new(),
        }
    }

    pub(super) fn adopt(&self) {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .awaiting_adoption = false;
    }

    pub(super) fn unclaimed(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .awaiting_adoption
    }

    // At most one reader batch over the high water mark. Both the replay
    // ring and this queue share the same immutable String allocation.
    pub(super) fn enqueue(&self, sequence: u64, data: Arc<String>, meaningful: bool) -> Action {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.closed {
            return Action::Closed;
        }
        let direct = state.chunks.len() < DIRECT_PACKETS
            && data.len() <= workspace::DIRECT_BYTES
            && state.bytes + data.len() < WINDOW_BYTES;
        state.bytes += data.len();
        state
            .chunks
            .push_back((PtyReplayChunk::new(sequence, data), meaningful));
        if state.announced {
            Action::Queued
        } else if direct {
            Action::Direct
        } else {
            state.announced = true;
            Action::Notify
        }
    }

    pub(super) fn wait_for_space(&self, notify: impl Fn()) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !state.full() {
            return;
        }
        workspace::OUTPUT_WAITS.fetch_add(1, Relaxed);
        while state.full() && !state.closed {
            let (next, timeout) = self
                .space
                .wait_timeout(state, RETRY_DELAY)
                .unwrap_or_else(|e| e.into_inner());
            state = next;
            if timeout.timed_out() && state.full() && !state.closed {
                // Retry a lost wakeup, never discard data on a timeout.
                drop(state);
                notify();
                state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            }
        }
    }

    // EOF can precede child.wait() by an arbitrary interval. Leave the last
    // records readable on the usual channel, even if the exit event itself
    // outruns a binary reply or a renderer replacement races the wait.
    pub(super) fn seal(&self) -> Option<u64> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.closed = true;
        self.space.notify_all();
        let sequence = state.chunks.back()?.0.through();
        self.last.get_or_init(|| sequence);
        Some(sequence)
    }

    pub(super) fn complete(&self, parsed: u64) -> bool {
        self.sealed_through().is_some_and(|last| parsed >= last)
    }

    pub(super) fn sealed_through(&self) -> Option<u64> {
        self.last.get().copied()
    }

    // Explicit close or a renderer replacement cancels any parked writer.
    pub(super) fn finish(&self) -> VecDeque<(PtyReplayChunk, bool)> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.closed = true;
        state.bytes = 0;
        self.space.notify_all();
        // Release the backing allocation after dropping the stream lock.
        // A renderer restart can cancel many full replay queues at once.
        std::mem::take(&mut state.chunks)
    }

    fn collect(&self, cursor: &Cursor, limit: usize) -> Page {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.awaiting_adoption = false;
        let full = state.full();
        while state
            .chunks
            .front()
            .is_some_and(|(chunk, _)| chunk.through() <= cursor.parsed)
        {
            let (chunk, _) = state.chunks.pop_front().unwrap();
            state.bytes -= chunk.bytes();
        }
        if full && !state.full() {
            self.space.notify_one();
        }
        let Some(received) = cursor.received else {
            return Page::default();
        };
        let mut page = Page::default();
        for (chunk, meaningful) in &state.chunks {
            if chunk.through() <= received {
                continue;
            }
            let mut chunk = chunk.clone();
            if received >= chunk.sequence {
                chunk.skip((received - chunk.sequence + 1) as usize);
            }
            let count = chunk.count();
            let (records, headers) = if cursor.packed && count > 1 {
                (1, 16)
            } else {
                (count as u32, 12 * count)
            };
            let encoded = headers + chunk.bytes();
            if limit == 0 || (page.wire_bytes != 0 && page.wire_bytes + encoded > limit) {
                state.announced = true;
                page.more = true;
                return page;
            }
            page.wire_bytes += encoded;
            page.records += records;
            page.chunks.push((chunk, *meaningful));
        }
        // Atomically re-arm the leading edge. The next emit may overtake
        // this response, which the renderer orders by sequence.
        state.announced = false;
        page
    }
}

#[derive(Deserialize)]
pub(crate) struct Cursor {
    id: String,
    parsed: u64,
    received: Option<u64>,
    foreground: bool,
    #[serde(default)]
    packed: bool,
}

// V1, little endian. Each requested stream has an index and count (high
// bit = more), then records of sequence, UTF-8 length (high bit = activity)
// and bytes. When requested, bit 30 marks a packed recovery page. It
// carries the final sequence and an extra u32 packet count before the
// text. Live writes still use individual records with activity flags.
fn collect_batch(cursors: &[Cursor], streams: &[Option<Arc<Stream>>]) -> Vec<u8> {
    // Capture the immutable page descriptors first. The reader already
    // calculated their encoded sizes for flow control. Reserve exactly
    // one response buffer, then copy after releasing every stream lock.
    let mut wire = 0;
    let mut pages = Vec::new();
    for (index, (cursor, stream)) in cursors.iter().zip(streams).enumerate() {
        let Some(stream) = stream else {
            continue;
        };
        let limit = if cursor.foreground {
            128 * 1024
        } else {
            64 * 1024
        };
        let page = stream.collect(cursor, limit.min(BATCH_BYTES.saturating_sub(wire)));
        if page.chunks.is_empty() && !page.more {
            continue;
        }
        wire += 8 + page.wire_bytes;
        pages.push((index, cursor, page));
    }
    let mut count = 0;
    let mut bytes = Vec::with_capacity(wire);
    for (index, cursor, page) in pages {
        bytes.extend_from_slice(&(index as u32).to_le_bytes());
        bytes.extend_from_slice(&(page.records | ((page.more as u32) << 31)).to_le_bytes());
        for (chunk, meaningful) in page.chunks {
            if cursor.packed && chunk.count() > 1 {
                let data = chunk.text().as_bytes();
                bytes.extend_from_slice(&chunk.through().to_le_bytes());
                bytes.extend_from_slice(&(data.len() as u32 | (1 << 30)).to_le_bytes());
                bytes.extend_from_slice(&(chunk.count() as u32).to_le_bytes());
                bytes.extend_from_slice(data);
                count += data.len();
                continue;
            }
            for (sequence, data) in chunk.records() {
                bytes.extend_from_slice(&sequence.to_le_bytes());
                bytes.extend_from_slice(
                    &(data.len() as u32 | ((meaningful as u32) << 31)).to_le_bytes(),
                );
                bytes.extend_from_slice(data.as_bytes());
                count += data.len();
            }
        }
    }
    debug_assert_eq!(bytes.len(), wire);
    if count > 0 {
        workspace::IPC_BATCHES.fetch_add(1, Relaxed);
        workspace::IPC_BYTES.fetch_add(count as u64, Relaxed);
        workspace::BINARY_BYTES.fetch_add(count as u64, Relaxed);
    }
    bytes
}

// A renderer reload may find a live PTY with no saved tab (for example
// after a failed state load). There is no xterm parser to issue credits
// for it. Keep the native PTY, API and replay running until a later adoption.
#[tauri::command]
pub(crate) async fn release_unclaimed_pty_output(
    webview: tauri::Webview,
    renderer_id: String,
    ids: Vec<String>,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("terminal output is restricted to the main webview".into());
    }
    let mut delivery = RENDERER_DELIVERY
        .lock()
        .map_err(|_| "renderer delivery state poisoned")?;
    delivery.release_unclaimed(&renderer_id, &ids);
    Ok(())
}

#[tauri::command]
pub(crate) async fn read_pty_output(
    webview: tauri::Webview,
    renderer_id: String,
    cursors: Vec<Cursor>,
) -> Result<tauri::ipc::Response, String> {
    if webview.label() != "main" {
        return Err("terminal output is restricted to the main webview".into());
    }
    let streams = {
        let mut delivery = RENDERER_DELIVERY
            .lock()
            .map_err(|_| "renderer delivery state poisoned")?;
        if delivery.listener_id.as_deref() != Some(&renderer_id) {
            return Err("expired terminal renderer".into());
        }
        if delivery.streams.is_none() {
            return Err("terminal delivery unavailable".into());
        }
        cursors
            .iter()
            .map(|cursor| delivery.output_for_read(&cursor.id, cursor.parsed))
            .collect::<Vec<_>>()
    };
    Ok(tauri::ipc::Response::new(collect_batch(&cursors, &streams)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::mpsc, thread};

    fn cursor(parsed: u64, received: Option<u64>) -> Cursor {
        Cursor {
            id: "session".into(),
            parsed,
            received,
            foreground: true,
            packed: false,
        }
    }

    #[test]
    fn recovery_pages_precede_live_output_and_exit_retains_unparsed_bytes() {
        let packets = (201..=216)
            .map(|sequence| {
                PtyReplayChunk::new(sequence, Arc::new(format!("{sequence:04}").repeat(8192)))
            })
            .collect::<Vec<_>>();
        let first = packets[0].data.clone();
        let stream = Stream::with_replay(packets);
        assert_eq!(
            stream.enqueue(217, Arc::new("live".into()), true),
            Action::Queued
        );
        let Page {
            chunks: page, more, ..
        } = stream.collect(&cursor(200, Some(200)), 128 * 1024);
        assert!(more && Arc::ptr_eq(&page[0].0.data, &first));
        assert!(page
            .iter()
            .all(|(p, activity)| p.sequence < 217 && !activity));
        let parsed = page.last().unwrap().0.sequence;
        let Page {
            chunks: page, more, ..
        } = stream.collect(&cursor(parsed, Some(parsed)), usize::MAX);
        assert!(!more && page.last().unwrap().1);
        assert_eq!(stream.seal(), Some(217));
        let Page {
            chunks: tail, more, ..
        } = stream.collect(&cursor(parsed, Some(parsed)), usize::MAX);
        assert!(!more);
        assert_eq!(tail.first().unwrap().0.sequence, parsed + 1);
        assert_eq!(tail.last().unwrap().0.data.as_str(), "live");
        assert_eq!(tail.len(), (217 - parsed) as usize);
        stream.collect(&cursor(217, None), 0);
        assert!(stream.complete(217));
        assert!(stream.finish().is_empty());
    }

    #[test]
    fn packed_replay_and_individual_writes_return_identical_records_on_mid_page_retry() {
        let mut history = crate::pty::PtyReplayBuffer::default();
        let mut packets = vec![];
        for i in 0..40000 {
            let data = Arc::new(if i % 17 == 0 { "🚀\r\n" } else { "x" }.to_owned());
            let sequence = history.append(data.clone(), 50000);
            packets.push(PtyReplayChunk::new(sequence, data));
        }
        let (pages, end, truncated) = history.snapshot();
        assert!(truncated);
        let start = pages[0].sequence;
        assert!(pages[0].count() > 137);
        let packed = Arc::new(Stream::with_replay(pages));
        let plain = Arc::new(Stream::with_replay(packets));
        for stream in [&packed, &plain] {
            assert_eq!(stream.seal(), Some(end));
        }
        // Simulate direct events that overlapped the adoption snapshot.
        // Retry each page from the same cursor before returning credit.
        let mut parsed = start + 136;
        while parsed < end {
            let ask = || {
                vec![Cursor {
                    foreground: false,
                    ..cursor(parsed, Some(parsed))
                }]
            };
            let bytes = collect_batch(&ask(), &[Some(packed.clone())]);
            assert_eq!(bytes, collect_batch(&ask(), &[Some(packed.clone())]));
            assert!(bytes.len() <= 65536 + 8);
            let reference = collect_batch(&ask(), &[Some(plain.clone())]);
            assert!(bytes[8..].eq(&reference[8..bytes.len()]));
            let flags = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
            let count = u64::from(flags & 0x7fff_ffff);
            assert!(count > 0);
            parsed += count;
            assert_eq!(flags >> 31 != 0, parsed != end);
        }
        assert_eq!(parsed, end);
        packed.collect(&cursor(end, None), 0);
        assert!(packed.finish().is_empty());
    }

    #[test]
    fn compact_binary_recovery_retries_at_exact_utf8_boundaries_and_keeps_live_flags() {
        let mut history = crate::pty::PtyReplayBuffer::default();
        for data in ["old", "中", "intervening", "\u{feff}", "🚀", "\x1b[m"] {
            history.append_with_limit(data, 23);
        }
        let (pages, _, _) = history.snapshot();
        assert_eq!(pages[0].sequence, 3);
        let stream = Arc::new(Stream::with_replay(pages));
        stream.enqueue(7, Arc::new("live".into()), true);
        assert_eq!(stream.seal(), Some(7));
        let ask = |seq| {
            let mut request = cursor(seq, Some(seq));
            request.packed = true;
            collect_batch(&[request], &[Some(stream.clone())])
        };
        let page = ask(2);
        assert_eq!(&page[0..8], [0, 0, 0, 0, 2, 0, 0, 0]);
        assert_eq!(&page[8..16], 6u64.to_le_bytes());
        assert_eq!(&page[16..24], [21, 0, 0, 64, 4, 0, 0, 0]);
        assert_eq!(&page[24..45], "intervening\u{feff}🚀\x1b[m".as_bytes());
        let retry = ask(3);
        assert_eq!(retry, ask(3));
        assert_eq!(&retry[16..24], [10, 0, 0, 64, 3, 0, 0, 0]);
        assert_eq!(&retry[24..34], "\u{feff}🚀\x1b[m".as_bytes());
        assert_eq!(&retry[34..42], 7u64.to_le_bytes());
        assert_eq!(&retry[42..], [4, 0, 0, 128, b'l', b'i', b'v', b'e']);
        // A single remaining packet is a normal uncompressed record.
        assert_eq!(&ask(5)[16..23], [3, 0, 0, 0, 27, b'[', b'm']);
        assert!(ask(7).is_empty());
        assert!(stream.finish().is_empty());
    }

    #[test]
    fn tiny_recovery_records_obey_the_wire_limit_including_headers() {
        let stream = Stream::with_replay(
            (1..10000)
                .map(|sequence| PtyReplayChunk::new(sequence, Arc::new("x".into())))
                .collect(),
        );
        let Page { chunks, more, .. } = stream.collect(&cursor(0, Some(0)), 130);
        assert!(more);
        assert_eq!(chunks.len(), 10);
    }

    #[test]
    fn a_full_reply_preserves_wakeups_and_indices_for_every_waiting_stream() {
        let payload = Arc::new("x".repeat(65520));
        let streams: Vec<_> = (0..17)
            .map(|_| {
                let stream = Arc::new(Stream::default());
                stream.enqueue(1, payload.clone(), false);
                Some(stream)
            })
            .collect();
        let mut requests: Vec<_> = streams.iter().map(|_| cursor(0, Some(0))).collect();
        for start in [0, 8, 16] {
            let reply = collect_batch(&requests, &streams);
            let mut offset = 0;
            for (i, request) in requests.iter_mut().enumerate().skip(start) {
                assert_eq!(&reply[offset..offset + 4], &(i as u32).to_le_bytes());
                let flags = u32::from_le_bytes(reply[offset + 4..offset + 8].try_into().unwrap());
                offset += 8;
                if i < start + 8 {
                    assert_eq!(flags, 1);
                    assert_eq!(&reply[offset..offset + 8], &1u64.to_le_bytes());
                    offset += 12;
                    assert_eq!(&reply[offset..offset + payload.len()], payload.as_bytes());
                    offset += payload.len();
                    *request = cursor(1, None);
                } else {
                    assert_eq!(flags, 1 << 31);
                }
            }
            assert_eq!(reply.len(), offset);
        }
        assert!(collect_batch(&requests, &streams).is_empty());
        assert!(streams.into_iter().flatten().all(|s| s.finish().is_empty()));
    }

    #[test]
    fn a_lost_quiet_echo_is_announced_again_then_idle_waits_stop() {
        let stream = Arc::new(Stream::default());
        let mut retry = Retry::default();
        assert_eq!(
            stream.enqueue(1, Arc::new("prompt".into()), true),
            Action::Direct
        );
        retry.track(&stream);
        let due = retry
            .deadline(Instant::now(), || panic!("too early"))
            .unwrap();
        let mut wakes = 0;
        let next = retry.deadline(due, || wakes += 1).unwrap();
        assert_eq!(wakes, 1);
        assert_eq!(stream.collect(&cursor(0, Some(0)), 128).chunks.len(), 1);
        stream.collect(&cursor(1, None), 0);
        assert!(retry.deadline(next, || panic!("already parsed")).is_none());
        retry.track(&stream);
        stream.finish();
        assert!(retry
            .deadline(next + RETRY_DELAY, || panic!("closed"))
            .is_none());
    }

    #[test]
    fn inline_echo_then_idempotent_binary_reads_and_rearm() {
        let stream = Arc::new(Stream::default());
        let hello = Arc::new("x".into());
        let payload = Arc::new("\u{feff}你好\r\n\x1b[2J🚀".repeat(900));
        assert_eq!(stream.enqueue(1, hello, true), Action::Direct);
        assert_eq!(stream.enqueue(2, payload.clone(), false), Action::Notify);
        assert_eq!(
            stream.enqueue(3, Arc::new("tail".into()), true),
            Action::Queued
        );
        let batch = || collect_batch(&[cursor(1, Some(1))], &[Some(stream.clone())]);
        let raw = batch();
        assert_eq!(raw, batch(), "lost response may be retried");
        assert_eq!(&raw[0..8], [0, 0, 0, 0, 2, 0, 0, 0]);
        assert_eq!(&raw[8..16], 2_u64.to_le_bytes());
        assert_eq!(&raw[16..20], (payload.len() as u32).to_le_bytes());
        assert_eq!(&raw[20..20 + payload.len()], payload.as_bytes());
        assert_eq!(
            &raw[raw.len() - 8..],
            [4, 0, 0, 128, b't', b'a', b'i', b'l']
        );
        assert_eq!(
            stream.enqueue(4, Arc::new("z".into()), true),
            Action::Direct
        );
        let Page {
            chunks: packets,
            more,
            ..
        } = stream.collect(&cursor(1, Some(1)), 4);
        assert!(more);
        assert_eq!(packets.len(), 1);
        assert!(Arc::ptr_eq(&packets[0].0.data, &payload));
        stream.collect(&cursor(3, None), 0);
        stream.collect(&cursor(2, None), 0);
        let tail = stream.finish();
        assert_eq!(tail.len(), 1);
        assert_eq!(tail[0].0.sequence, 4);
        assert_eq!(stream.enqueue(5, payload, true), Action::Closed);
    }

    #[test]
    fn packet_and_byte_limits_hold_until_parsed_or_canceled() {
        for (size, count) in [(1, WINDOW_PACKETS), (65536, WINDOW_BYTES / 65536)] {
            let stream = Arc::new(Stream::default());
            for sequence in 1..=count {
                stream.enqueue(sequence as u64, Arc::new("x".repeat(size)), false);
            }
            assert!(stream.state.lock().unwrap().full());
            let (done, signal) = mpsc::channel();
            let producer = stream.clone();
            let worker = thread::spawn(move || {
                producer.wait_for_space(|| {});
                done.send(()).unwrap();
            });
            let _ = stream.collect(&cursor(0, Some(count as u64)), WINDOW_BYTES);
            assert!(
                signal.recv_timeout(Duration::from_millis(20)).is_err(),
                "receiving is not parsing"
            );
            let other = Stream::default();
            assert_eq!(
                other.enqueue(1, Arc::new("echo".into()), true),
                Action::Direct
            );
            if size == 1 {
                stream.collect(&cursor(1, None), 0);
                assert_eq!(stream.finish().len(), count - 1);
            } else {
                assert_eq!(stream.finish().len(), count);
            }
            signal.recv_timeout(Duration::from_secs(2)).unwrap();
            worker.join().unwrap();
        }
    }

    #[test]
    #[cfg(unix)]
    fn os_pty_survives_slow_mirror_promotions_and_resizes_byte_for_byte() {
        use crate::pty::batch;
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        use std::{fs, io::Write, path::PathBuf};
        struct Fixture(PathBuf);
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = fs::remove_file(&self.0);
            }
        }
        let expected = "\x1b[34m日本語 🚀 e\u{301} [step 2049] ✓\x1b[0m".repeat(150_000);
        let path = std::env::temp_dir().join(format!(
            "agents-ui-pty-stream-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut file = fs::File::create_new(&path).unwrap();
        let fixture = Fixture(path);
        file.write_all(expected.as_bytes()).unwrap();
        drop(file);
        let size = PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        };
        let pair = native_pty_system().openpty(size).unwrap();
        let mut cat = CommandBuilder::new("/bin/cat");
        cat.arg(&fixture.0);
        let mut child = pair.slave.spawn_command(cat).unwrap();
        drop(pair.slave);
        let reader = pair.master.try_clone_reader().unwrap();
        let (tx, rx) = mpsc::sync_channel(4);
        let tx = Arc::new(tx);
        let schedule = Arc::new(workspace::Schedule::default());
        schedule.bind_output(&tx);
        schedule.set(3);
        let read = thread::spawn(move || batch::read(reader, tx));
        let stream = Arc::new(Stream::default());
        let producer = stream.clone();
        let priority = schedule.clone();
        let (blocked, seen) = mpsc::channel();
        let worker = thread::spawn(move || {
            let mut n = 0;
            while let Ok(first) = rx.recv() {
                if first.is_empty() {
                    continue;
                }
                if !batch::burst(first, &rx, &priority, |data| {
                    n += 1;
                    producer.enqueue(n, Arc::new(data), true);
                    if producer.state.lock().unwrap().full() {
                        blocked.send(()).unwrap();
                        producer.wait_for_space(|| {});
                    }
                }) {
                    break;
                }
            }
            n
        });
        seen.recv_timeout(Duration::from_secs(10)).unwrap();
        let mut parsed = 0;
        let mut text = String::new();
        let start = Instant::now();
        while text.len() < expected.len() {
            assert!(start.elapsed() < Duration::from_secs(30));
            let page = stream
                .collect(&cursor(parsed, Some(parsed)), 64 * 1024)
                .chunks;
            if page.is_empty() {
                assert!(!worker.is_finished() || !stream.state.lock().unwrap().chunks.is_empty());
                thread::yield_now();
                continue;
            }
            for (p, _) in page {
                assert_eq!(parsed + 1, p.sequence);
                text.push_str(&p.data);
                parsed += 1;
            }
            schedule.set(if parsed % 2 == 0 { 0 } else { 3 });
            pair.master
                .resize(PtySize {
                    cols: 80 + (parsed % 20) as u16,
                    ..size
                })
                .unwrap();
        }
        stream.collect(&cursor(parsed, None), 0);
        assert!(child.wait().unwrap().success());
        read.join().unwrap();
        assert_eq!(worker.join().unwrap(), parsed);
        assert!(stream.finish().is_empty());
        assert!(text == expected);
    }

    #[test]
    fn simultaneous_floods_release_every_byte_in_order() {
        let streams = (0..12)
            .map(|_| Arc::new(Stream::default()))
            .collect::<Vec<_>>();
        let mut producers = Vec::new();
        const END: u64 = 128;
        for stream in streams.iter().cloned() {
            producers.push(thread::spawn(move || {
                for n in 1..=END {
                    let chunk = Arc::new(format!("{n:04}").repeat(8192));
                    stream.enqueue(n, chunk, true);
                    stream.wait_for_space(|| {});
                }
            }));
        }
        let mut parsed = vec![0; streams.len()];
        let start = std::time::Instant::now();
        while parsed.iter().any(|&n| n < END) {
            assert!(start.elapsed() < Duration::from_secs(20));
            for (stream, n) in streams.iter().zip(parsed.iter_mut()) {
                let packets = stream.collect(&cursor(*n, Some(*n)), 64 * 1024).chunks;
                for (chunk, _) in packets {
                    *n += 1;
                    assert_eq!(chunk.sequence, *n);
                    assert_eq!(chunk.data.as_str(), format!("{n:04}").repeat(8192));
                }
            }
            thread::yield_now();
        }
        for stream in &streams {
            stream.collect(&cursor(END, None), 0);
            assert!(stream.finish().is_empty());
        }
        for thread in producers {
            thread.join().unwrap();
        }
    }
}
