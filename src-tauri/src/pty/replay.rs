//! The replay ring is distinct from live delivery. Keep exact packet boundaries
//! for deduplication across renderer handshakes, even for single-key echoes.
use serde::{Serialize, Serializer};
use std::collections::VecDeque;
use std::sync::Arc;

const SMALL: usize = 64;
// Even 4096 one-byte writes with 12-byte binary headers fit a background read.
const PAGE: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PtyReplayChunk {
    pub(super) sequence: u64,
    pub(super) data: Arc<String>,
    // Exclusive UTF-8 byte ends, only allocated when combining small writes.
    ends: Option<Arc<Vec<u16>>>,
    first: usize,
}

impl PtyReplayChunk {
    pub(super) fn new(sequence: u64, data: Arc<String>) -> Self {
        Self {
            sequence,
            data,
            ends: None,
            first: 0,
        }
    }

    fn extend(&mut self, data: &str) -> bool {
        if data.is_empty()
            || data.len() > SMALL
            || self.data.len() + data.len() > PAGE
            || (self.ends.is_none() && self.data.len() > SMALL)
        {
            return false;
        }
        // The leading packet may still be in flight. Once packed, only a
        // new recovery snapshot can share this page with the live writer.
        let ends = self
            .ends
            .get_or_insert_with(|| Arc::new(vec![self.data.len() as u16]));
        Arc::make_mut(&mut self.data).push_str(data);
        Arc::make_mut(ends).push(self.data.len() as u16);
        true
    }

    pub(super) fn count(&self) -> usize {
        self.ends.as_ref().map_or(1, |ends| ends.len() - self.first)
    }

    pub(super) fn through(&self) -> u64 {
        self.sequence + (self.count() - 1) as u64
    }

    fn start(&self, index: usize) -> usize {
        if index == 0 {
            0
        } else {
            self.ends.as_ref().unwrap()[index - 1] as usize
        }
    }

    pub(super) fn bytes(&self) -> usize {
        self.text().len()
    }

    pub(super) fn text(&self) -> &str {
        &self.data[self.start(self.first)..]
    }

    // Only advance the view. A snapshot of this page may still be in use
    // by an exited session, a binary read or a listener being replaced.
    pub(super) fn skip(&mut self, count: usize) {
        debug_assert!(count < self.count());
        self.first += count;
        self.sequence += count as u64;
    }

    // Called with the delivery lock held. A burst can displace thousands
    // of key echoes. Find the first complete packet boundary in one page
    // search. None means the entire page must leave the ring.
    fn trim_prefix(&mut self, minimum: usize) -> Option<usize> {
        let ends = &self.ends.as_ref()?[self.first..];
        let start = self.start(self.first);
        let target = start + minimum;
        if target >= self.data.len() {
            return None;
        }
        let last = if ends[0] as usize >= target {
            0 // The usual one-key echo.
        } else {
            ends.partition_point(|&end| (end as usize) < target)
        };
        if last + 1 == ends.len() {
            return None;
        }
        let removed = ends[last] as usize - start;
        self.skip(last + 1);
        Some(removed)
    }

    pub(super) fn records(&self) -> impl ExactSizeIterator<Item = (u64, &str)> {
        let mut start = self.start(self.first);
        (0..self.count()).map(move |i| {
            let end = self
                .ends
                .as_ref()
                .map_or(self.data.len(), |ends| ends[self.first + i] as usize);
            let text = &self.data[start..end];
            start = end;
            (self.sequence + i as u64, text)
        })
    }
}

#[derive(Default)]
pub(super) struct PtyReplayBuffer {
    chunks: VecDeque<PtyReplayChunk>,
    total_bytes: usize,
    last_sequence: u64,
    truncated: bool,
}

impl PtyReplayBuffer {
    #[cfg(test)]
    pub(super) fn append_with_limit(&mut self, data: &str, max_bytes: usize) -> u64 {
        self.append(Arc::new(data.to_owned()), max_bytes)
    }

    pub(super) fn append(&mut self, data: Arc<String>, max_bytes: usize) -> u64 {
        self.last_sequence = self.last_sequence.wrapping_add(1).max(1);
        let sequence = self.last_sequence;
        if data.len() > max_bytes {
            self.chunks.clear();
            self.total_bytes = 0;
            self.truncated = true;
            return sequence;
        }
        // Evict before insertion. An extra entry at an exact power of two
        // would otherwise double the ring's allocation for its lifetime.
        let available = max_bytes - data.len();
        while self.total_bytes > available {
            let Some(first) = self.chunks.front_mut() else {
                break;
            };
            self.truncated = true;
            if let Some(removed) = first.trim_prefix(self.total_bytes - available) {
                self.total_bytes -= removed;
            } else {
                self.total_bytes -= first.bytes();
                self.chunks.pop_front();
            }
        }
        self.total_bytes += data.len();
        if data.len() > SMALL
            || !self
                .chunks
                .back_mut()
                .is_some_and(|last| last.extend(&data))
        {
            self.chunks.push_back(PtyReplayChunk::new(sequence, data));
        }
        sequence
    }

    pub(super) fn snapshot(&self) -> (Vec<PtyReplayChunk>, u64, bool) {
        (
            self.chunks.iter().cloned().collect(),
            self.last_sequence,
            self.truncated,
        )
    }
}

// Older renderers and mismatched adoptions still use the original JSON
// protocol. Serialize borrowed packet slices without expanding the history.
pub(super) fn serialize<S: Serializer>(
    chunks: &[PtyReplayChunk],
    serializer: S,
) -> Result<S::Ok, S::Error> {
    #[derive(Serialize)]
    struct Packet<'a> {
        sequence: u64,
        data: &'a str,
    }
    serializer.collect_seq(
        chunks
            .iter()
            .flat_map(PtyReplayChunk::records)
            .map(|(sequence, data)| Packet { sequence, data }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_burst_evicts_only_whole_packets_even_inside_the_final_scalar() {
        let mut ring = PtyReplayBuffer::default();
        for _ in 0..PAGE - 8 {
            ring.append_with_limit("x", PAGE);
        }
        ring.append_with_limit("🚀", PAGE);
        ring.append_with_limit("🦦", PAGE);
        let original = ring.snapshot().0;
        ring.append_with_limit(&"z".repeat(PAGE - 7), PAGE);
        let (pages, _, _) = ring.snapshot();
        assert_eq!(pages[0].text(), "🦦");
        assert_eq!(pages[0].sequence, (PAGE - 6) as u64);
        assert_eq!(ring.total_bytes, PAGE - 3);
        ring.append_with_limit("more", PAGE);
        assert_eq!(ring.snapshot().0[0].sequence, (PAGE - 5) as u64);
        assert_eq!(pages[0].text(), "🦦");
        assert_eq!(original[0].text().len(), PAGE);
    }

    #[test]
    fn packed_replay_is_identical_to_per_packet_eviction_and_json() {
        let mut ring = PtyReplayBuffer::default();
        let mut reference = VecDeque::new();
        let mut bytes = 0;
        let mut seed = 41_u32;
        let mut previous: Option<(Vec<PtyReplayChunk>, serde_json::Value)> = None;
        let limit = 12345;
        for n in 1..=24000 {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let text = match seed % 16 {
                0 => "a".repeat(65 + (seed as usize % 117)),
                1 => "\x1b[34m日本 e\u{301}".into(),
                2 => "🐱".repeat(16),
                3 => "\r\n".into(),
                _ => "k".into(),
            };
            bytes += text.len();
            assert_eq!(ring.append_with_limit(&text, limit), n);
            reference.push_back((n, text));
            while bytes > limit {
                bytes -= reference.pop_front().unwrap().1.len();
            }
            if n % 613 == 0 {
                let (pages, through, truncated) = ring.snapshot();
                assert_eq!(through, n);
                assert_eq!(truncated, reference[0].0 > 1);
                assert_eq!(
                    pages.iter().map(PtyReplayChunk::bytes).sum::<usize>(),
                    bytes
                );
                assert!(pages
                    .iter()
                    .flat_map(PtyReplayChunk::records)
                    .eq(reference.iter().map(|(seq, data)| (*seq, data.as_str()))));
                let json = |p: &[PtyReplayChunk]| {
                    super::serialize(p, serde_json::value::Serializer).unwrap()
                };
                let saved = json(&pages);
                assert_eq!(saved.as_array().unwrap().len(), reference.len());
                for (entry, (seq, data)) in saved.as_array().unwrap().iter().zip(&reference) {
                    assert_eq!(entry["sequence"], *seq);
                    assert_eq!(entry["data"], *data);
                }
                // Include concurrent packing into the shared last page and
                // partial eviction from the first page after the snapshot.
                if let Some((old, expected)) = previous.take() {
                    assert_eq!(json(&old), expected);
                }
                previous = Some((pages, saved));
            }
        }
    }

    #[test]
    fn a_full_history_of_single_key_echoes_retains_pages_instead_of_one_arc_per_key() {
        let mut ring = PtyReplayBuffer::default();
        let limit = super::super::PTY_REPLAY_MAX_BYTES;
        for i in 0..limit + 157 {
            ring.append_with_limit(if i % 2 == 0 { "x" } else { "y" }, limit);
        }
        let (pages, through, truncated) = ring.snapshot();
        assert!(truncated && through == limit as u64 + 157);
        assert_eq!(pages.len(), limit / PAGE + 1);
        assert_eq!(
            pages.iter().map(PtyReplayChunk::bytes).sum::<usize>(),
            limit
        );
        for (i, (seq, text)) in pages.iter().flat_map(PtyReplayChunk::records).enumerate() {
            assert_eq!(seq, 158 + i as u64);
            assert_eq!(text, if i % 2 == 0 { "y" } else { "x" });
        }
    }
}
