//! Keep a submitted prompt and its delayed Return keys in the same PTY
//! reservation. No synchronous mutex or blocking worker spans the key delay.
use serde::Deserialize;
use std::num::NonZeroU8;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

#[cfg(target_os = "macos")]
const BULK_CHUNK: usize = 4096;

// On macOS concurrent large writes contend in the tty drivers, even for
// unrelated PTYs. Take short turns for bulk writes only. This is a throughput
// optimization, never the source of ordering (the per-PTY lock below is).
#[cfg(target_os = "macos")]
fn bulk_turn() -> std::sync::mpsc::SyncSender<()> {
    use std::sync::{mpsc, Mutex};
    static TAIL: Mutex<Option<mpsc::Receiver<()>>> = Mutex::new(None);

    // Each writer waits only on its predecessor. The first signal marks
    // the start of the actual write. Dropping the sender on success, error
    // or unwind releases the next writer. No shared lock spans any I/O.
    let (release, queued) = mpsc::sync_channel(1);
    let previous = TAIL
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .replace(queued);
    if let Some(previous) = previous {
        // A healthy long queue can take several ms to reach us. Once the
        // previous writer starts, bypass a stalled reader promptly. Timing
        // out only relaxes cross-PTY scheduling, never skips a byte.
        if previous.recv_timeout(Duration::from_millis(32)).is_ok() {
            let _ = previous.recv_timeout(Duration::from_millis(1));
        }
    }
    let _ = release.send(());
    release
}

pub(super) fn write_all(
    writer: &mut (impl std::io::Write + ?Sized),
    bytes: &[u8],
) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    if bytes.len() > BULK_CHUNK {
        for part in bytes.chunks(BULK_CHUNK) {
            let _turn = bulk_turn();
            writer.write_all(part)?;
        }
        return Ok(());
    }
    writer.write_all(bytes)
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Submit {
    delay_ms: u8,
    enters: NonZeroU8,
}

impl Submit {
    pub(crate) fn once(delay_ms: u8) -> Self {
        Self {
            delay_ms,
            enters: NonZeroU8::MIN,
        }
    }

    pub(super) fn from_headers(
        delay: Option<&str>,
        enters: Option<&str>,
    ) -> Result<Option<Self>, &'static str> {
        match (delay, enters) {
            (None, None) => Ok(None),
            (Some(delay), Some(enters)) => Ok(Some(Self {
                delay_ms: delay.parse().map_err(|_| "Invalid submission delay")?,
                enters: enters.parse().map_err(|_| "Invalid submission count")?,
            })),
            _ => Err("Incomplete terminal submission"),
        }
    }
}

pub(super) async fn ordered(
    order: Arc<Mutex<()>>,
    data: String,
    submit: Option<Submit>,
    mut write: impl FnMut(&str) -> Result<bool, String> + Send + 'static,
) -> Result<(), String> {
    let mut started = Instant::now();
    let mut guard = order.lock_owned().await;
    let mut enters = submit.map_or(0, |s| s.enters.get());
    let mut delay = submit.map_or(0, |s| s.delay_ms);
    let mut body = (!data.is_empty() || submit.is_none()).then_some(data);
    loop {
        let part = body.take();
        if part.is_none() {
            if delay != 0 {
                tokio::time::sleep(Duration::from_millis(delay.into())).await;
                // The intentional key spacing is not PTY write latency.
                started = Instant::now();
            }
            enters -= 1;
            delay = 10;
        }
        // Move the reservation into the write. If the calling future is
        // cancelled, no later key may race a still-blocked write_all.
        let (next_guard, next_write, open) = tokio::task::spawn_blocking(move || {
            let result = write(part.as_deref().unwrap_or("\r"));
            crate::workspace::INPUT.record(started.elapsed());
            result.map(|open| (guard, write, open))
        })
        .await
        .map_err(|e| format!("write_to_session task failed: {e}"))??;
        if !open || enters == 0 {
            return Ok(());
        }
        guard = next_guard;
        write = next_write;
        started = Instant::now();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{mpsc, Mutex as Log};
    use tokio::sync::oneshot;

    #[cfg(target_os = "macos")]
    #[test]
    fn stalled_bulk_writes_do_not_block_other_ptys_or_skip_short_writes() {
        use std::io::{self, Write};
        struct Short(Vec<u8>);
        impl Write for Short {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                assert!(buf.len() <= BULK_CHUNK);
                let n = buf.len().min(37);
                self.0.extend_from_slice(&buf[..n]);
                Ok(n)
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let stalled = bulk_turn();
        let (completed, receiver) = mpsc::channel();
        let writer = std::thread::spawn(move || {
            let mut short = Short(Vec::new());
            let input = "a🚀東京\0".repeat(9000);
            write_all(&mut short, b"key").unwrap();
            write_all(&mut short, input.as_bytes()).unwrap();
            assert_eq!(short.0, format!("key{input}").as_bytes());
            completed.send(()).unwrap();
        });
        receiver.recv_timeout(Duration::from_secs(3)).unwrap();
        drop(stalled);
        writer.join().unwrap();
    }

    #[cfg(target_os = "macos")]
    fn raw_pair() -> (std::fs::File, std::fs::File) {
        use std::{fs::File, os::fd::FromRawFd, ptr::null_mut};
        // SAFETY: openpty initializes both distinct descriptors on success.
        // Each is then owned by one File. The fresh slave is valid for both
        // termios calls. No shell is started and no application PTY is used.
        unsafe {
            let (mut master, mut slave) = (-1, -1);
            assert_eq!(
                libc::openpty(&mut master, &mut slave, null_mut(), null_mut(), null_mut()),
                0
            );
            let files = (File::from_raw_fd(master), File::from_raw_fd(slave));
            let mut attr = std::mem::zeroed();
            assert_eq!(libc::tcgetattr(slave, &mut attr), 0);
            libc::cfmakeraw(&mut attr);
            attr.c_cc[libc::VMIN] = 0;
            attr.c_cc[libc::VTIME] = 50; // Fail a stalled read after five seconds.
            assert_eq!(libc::tcsetattr(slave, libc::TCSANOW, &attr), 0);
            files
        }
    }

    #[cfg(target_os = "macos")]
    fn simultaneous_pastes(bytes: usize, scheduled: bool) -> Duration {
        use std::io::{Read, Write};
        const COUNT: usize = 4;
        let mut pairs: Vec<_> = (0..COUNT).map(|_| raw_pair()).collect();
        let inputs: Vec<Vec<u8>> = (0..COUNT)
            .map(|i| (0..bytes).map(|p| (p + i * 31) as u8).collect())
            .collect();
        let ready = &std::sync::Barrier::new(COUNT * 2 + 1);
        let start = std::thread::scope(|scope| {
            for ((master, slave), input) in pairs.iter_mut().zip(&inputs) {
                scope.spawn(move || {
                    let mut received = vec![0; input.len()];
                    ready.wait();
                    slave.read_exact(&mut received).unwrap();
                    assert!(received == *input);
                });
                scope.spawn(move || {
                    ready.wait();
                    if scheduled {
                        write_all(master, input).unwrap();
                    } else {
                        master.write_all(input).unwrap();
                    }
                });
            }
            ready.wait();
            Instant::now()
        });
        start.elapsed()
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn simultaneous_os_pastes_reach_every_reader_byte_for_byte() {
        simultaneous_pastes(128 * 1024 + 7, true);
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "comparison for a quiet macOS host"]
    fn measure_bulk_paste_scheduling() {
        for scheduled in [false, true, true, false] {
            let elapsed = simultaneous_pastes(1_330_028, scheduled);
            eprintln!("4 concurrent macOS PTY writes, scheduled={scheduled}, {elapsed:?}");
        }
    }

    #[test]
    fn binary_and_json_requests_use_the_same_checked_submission() {
        assert_eq!(Submit::from_headers(None, None), Ok(None));
        let expected = Submit::from_headers(Some("50"), Some("1"))
            .unwrap()
            .unwrap();
        assert_eq!(expected, Submit::once(50));
        assert_eq!(
            serde_json::from_str::<Submit>(r#"{"enters":1,"delayMs":50}"#).unwrap(),
            expected
        );
        for (delay, count) in [
            (None, Some("1")),
            (Some("30"), None),
            (Some("0"), Some("0")),
            (Some("300"), Some("1")),
            (Some("1"), Some("-1")),
        ] {
            assert!(Submit::from_headers(delay, count).is_err());
        }
        assert!(serde_json::from_str::<Submit>(r#"{"enters":0,"delayMs":0}"#).is_err());
    }

    #[tokio::test]
    async fn concurrent_submissions_keep_each_delayed_return_with_its_body() {
        let order = Arc::new(Mutex::new(()));
        let log = Arc::new(Log::new(Vec::new()));
        let mut jobs = vec![];
        for i in 0..24 {
            let log = log.clone();
            let body = format!("prompt {i} 🚀");
            let submit = Submit::from_headers(Some("1"), Some("2")).unwrap();
            jobs.push(tokio::spawn(ordered(
                order.clone(),
                body,
                submit,
                move |data| {
                    log.lock().unwrap().push((i, data.to_owned()));
                    Ok(true)
                },
            )));
        }
        for job in jobs {
            job.await.unwrap().unwrap();
        }
        let log = log.lock().unwrap();
        assert_eq!(log.len(), 72);
        for parts in log.chunks_exact(3) {
            let i = parts[0].0;
            assert_eq!(parts[0].1, format!("prompt {i} 🚀"));
            assert_eq!(parts[1], (i, "\r".into()));
            assert_eq!(parts[2], (i, "\r".into()));
        }
    }

    #[tokio::test]
    async fn cancelling_a_blocked_write_keeps_its_slot_and_never_submits() {
        let order = Arc::new(Mutex::new(()));
        let (entered, event) = oneshot::channel();
        let (finish, release) = mpsc::sync_channel(1);
        let mut entered = Some(entered);
        let job = tokio::spawn(ordered(
            order.clone(),
            "paste".into(),
            Some(Submit::once(10)),
            move |part| {
                assert_eq!(part, "paste");
                entered.take().unwrap().send(()).unwrap();
                release.recv_timeout(Duration::from_secs(5)).unwrap();
                Ok(true)
            },
        ));
        event.await.unwrap();
        job.abort();
        assert!(job.await.unwrap_err().is_cancelled());
        assert!(order.try_lock().is_err());
        // A separate PTY stays writable, even before the first write returns.
        ordered(
            Arc::new(Mutex::new(())),
            String::new(),
            Some(Submit::once(0)),
            |part| {
                assert_eq!(part, "\r");
                Ok(true)
            },
        )
        .await
        .unwrap();
        finish.send(()).unwrap();
        let _slot = order.lock().await;
    }

    #[tokio::test]
    async fn aborted_and_failed_pastes_never_receive_an_enter() {
        let order = Arc::new(Mutex::new(()));
        for fail in [true, false] {
            let result = ordered(
                order.clone(),
                "paste".into(),
                Some(Submit::once(0)),
                move |part| {
                    assert_eq!(part, "paste");
                    if fail {
                        Err("partial write".into())
                    } else {
                        Ok(false)
                    }
                },
            )
            .await;
            assert_eq!(result.is_err(), fail);
            assert!(order.try_lock().is_ok());
        }
    }
}
