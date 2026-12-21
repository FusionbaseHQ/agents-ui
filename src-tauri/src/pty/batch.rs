//! PTY reads and coalescing share a bounded channel. A full channel blocks
//! only the corresponding reader so the kernel applies normal backpressure.
use crate::workspace::Schedule;
use std::io::{ErrorKind, Read};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender};
use std::sync::Arc;
use std::time::Instant;

const EMIT_BYTES: usize = 32 * 1024;

pub(super) fn read(mut reader: impl Read, tx: Arc<SyncSender<String>>) {
    let mut buffer = [0; 65536];
    let mut carry = Vec::new();
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => {
                let text = super::decode_utf8_stream(&mut carry, &buffer[..n]);
                if !text.is_empty() && tx.send(text).is_err() {
                    return;
                }
            }
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    if !carry.is_empty() {
        let _ = tx.send(String::from_utf8_lossy(&carry).into_owned());
    }
}

fn urgent(data: &str) -> bool {
    // An empty message is a promotion signal. Empty PTY reads never enter
    // this channel. Bells and cursor reports are latency sensitive too.
    data.is_empty() || data.contains('\x07') || data.contains("\x1b[6n")
}

fn gather(rx: &Receiver<String>, buffer: &mut String) -> bool {
    while buffer.len() < EMIT_BYTES {
        let Ok(next) = rx.try_recv() else { break };
        buffer.push_str(&next);
        if urgent(&next) {
            return true;
        }
    }
    false
}

// Send the first data immediately. A fixed deadline prevents a steady
// trickle from postponing the tail indefinitely. Returns false on EOF.
pub(super) fn burst(
    mut first: String,
    rx: &Receiver<String>,
    schedule: &Schedule,
    mut emit: impl FnMut(String),
) -> bool {
    gather(rx, &mut first);
    emit(first);
    let mut last_flush = Instant::now();
    let mut buffer = String::new();
    loop {
        let interval = schedule.interval();
        match rx.recv_timeout(interval.saturating_sub(last_flush.elapsed())) {
            Ok(data) => {
                let signal = urgent(&data);
                if buffer.is_empty() {
                    buffer = data;
                } else {
                    buffer.push_str(&data);
                }
                let flush = signal || gather(rx, &mut buffer);
                if flush || buffer.len() >= EMIT_BYTES || last_flush.elapsed() >= interval {
                    if !buffer.is_empty() {
                        emit(std::mem::take(&mut buffer));
                    }
                    last_flush = Instant::now();
                }
            }
            Err(reason) => {
                if !buffer.is_empty() {
                    emit(buffer);
                }
                return reason == RecvTimeoutError::Timeout;
            }
        }
    }
}
