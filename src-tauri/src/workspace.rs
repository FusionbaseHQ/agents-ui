//! Workspace scheduling and cheap, content-free counters. No per-frame events
//! are sent to the webview. A diagnostics request takes a cumulative snapshot.
use serde::Serialize;
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering::Relaxed};
use std::sync::{mpsc::SyncSender, Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

#[derive(Default)]
pub struct Schedule {
    tier: AtomicU8,
    output: OnceLock<Weak<SyncSender<String>>>,
    pub monitor: Mutex<Monitor>,
}

#[derive(Default)]
pub struct Monitor {
    revision: u64,
    idle: Option<Duration>,
    suppressed_until: Option<Instant>,
    run: Option<(Instant, Instant)>,
}

#[derive(Debug, PartialEq, Eq, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transition {
    pub revision: u64,
    pub working: bool,
    pub duration_ms: u64,
}

impl Monitor {
    pub fn watch(&mut self, revision: u64, idle_ms: Option<u64>) {
        if revision <= self.revision {
            return;
        }
        self.revision = revision;
        self.run = None;
        self.idle = idle_ms.map(|n| Duration::from_millis(n.clamp(250, 60000)));
    }

    pub fn resized(&mut self, now: Instant) {
        self.suppressed_until = Some(now + Duration::from_millis(900));
    }

    pub fn deadline(&self) -> Option<Instant> {
        self.run.map(|(_, deadline)| deadline)
    }

    pub fn update(
        &mut self,
        now: Instant,
        output: bool,
        may_start: bool,
    ) -> (bool, Option<Transition>) {
        let Some(idle) = self.idle else {
            return (false, None);
        };
        let revision = self.revision;
        if output
            && (may_start || self.run.is_some())
            && self.suppressed_until.is_none_or(|until| now >= until)
        {
            let start = self.run.map_or(now, |(start, _)| start);
            let first = self.run.is_none();
            self.run = Some((start, now + idle));
            return (
                true,
                first.then_some(Transition {
                    revision,
                    working: true,
                    duration_ms: 0,
                }),
            );
        }
        if let Some((start, deadline)) = self.run {
            if now >= deadline {
                self.run = None;
                return (
                    true,
                    Some(Transition {
                        revision,
                        working: false,
                        duration_ms: deadline.duration_since(start).as_millis() as u64,
                    }),
                );
            }
        }
        (true, None)
    }
}

#[derive(Debug, PartialEq, Eq, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Classification {
    pub needs_input: bool,
    pub snippet: Option<String>,
}

fn prompt(line: &str) -> bool {
    let line = line.to_ascii_lowercase();
    if ["[y/n]", "(y/n)", "[yes/no]", "(yes/no)"]
        .iter()
        .any(|s| line.contains(s))
    {
        return true;
    }
    let boundary = |c: char| !c.is_ascii_alphanumeric() && c != '_';
    if let Some(choice) = line.strip_prefix(['❯', '›', '>']) {
        let text = choice.trim_start();
        if text.starts_with("1.")
            || ["yes", "allow", "approve"].iter().any(|word| {
                text.strip_prefix(word)
                    .is_some_and(|s| s.chars().next().is_none_or(boundary))
            })
        {
            return true;
        }
    }
    [
        "do you want to",
        "would you like to",
        "shall i",
        "approve",
        "allow this",
        "allow once",
        "allow always",
        "confirm",
        "proceed?",
        "press enter",
        "enter to select",
        "choose an option",
        "select an option",
        "waiting for input",
        "waiting for approval",
        "waiting for confirmation",
        "waiting for your input",
        "waiting for your approval",
        "waiting for your confirmation",
    ]
    .iter()
    .any(|word| {
        line.match_indices(word).any(|(at, _)| {
            line[..at].chars().next_back().is_none_or(boundary)
                && line[at + word.len()..].chars().next().is_none_or(boundary)
        })
    })
}

// Rows arrive newest first. Only the single bounded reason crosses IPC.
pub fn classify(lines: impl Iterator<Item = String>) -> Classification {
    let mut result = Classification {
        needs_input: false,
        snippet: None,
    };
    for line in lines
        .filter(|s| !s.trim().chars().all(|c| "─━═-_=•·".contains(c)))
        .take(15)
    {
        let line = line.trim();
        result.needs_input = prompt(line);
        if result.snippet.is_none() || result.needs_input {
            result.snippet = Some(line.chars().take(140).collect());
        }
        if result.needs_input {
            break;
        }
    }
    result
}

impl Schedule {
    pub fn bind_output(&self, tx: &Arc<SyncSender<String>>) {
        // Never keep a disconnected PTY alive through its scheduler.
        let _ = self.output.set(Arc::downgrade(tx));
    }

    pub fn set(&self, tier: u8) {
        if self.tier.load(Relaxed) == tier {
            return;
        }
        let previous = self.tier.swap(tier, Relaxed);
        if tier < 2 && previous > tier {
            // Wake an emitter already waiting on a 32/64 ms trailing batch.
            // The reader never sends empty text. A full queue is already awake.
            if let Some(tx) = self.output.get().and_then(Weak::upgrade) {
                let _ = tx.try_send(String::new());
            }
        }
    }
    pub fn tier(&self) -> u8 {
        self.tier.load(Relaxed)
    }
    // A user keystroke must not wait behind a background batch. The first
    // output of every burst is always delivered immediately, at every tier.
    pub fn interval(&self) -> Duration {
        Duration::from_millis(match self.tier() {
            0 => 4,
            1 => 8,
            2 => 32,
            _ => 64,
        })
    }
}

// Only these packets can bypass the binary reader. Larger batches
// go through xterm's regular parser and need no dispatch instruction list.
pub const DIRECT_BYTES: usize = 8 * 1024;

// Incremental across PTY chunks, including OSC and string terminators split
// between reads. OSC metadata and cursor positioning are not agent activity.
#[derive(Default, Debug, Clone, Copy)]
enum Parse {
    #[default]
    Text,
    Escape,
    Csi,
    String,
    StringEscape,
}

#[derive(Default)]
pub struct Activity {
    parser: Parse,
    punctuation: bool,
    pub ops: Option<Vec<i32>>,
}
impl Activity {
    pub fn observe(&mut self, data: &str) -> bool {
        use Parse::*;
        let mut active = false;
        // A positive number copies that many Unicode scalars. Negative C0
        // codes execute a control. Negative CSI finals carry a span length
        // followed by the number of decoded numeric parameters and values.
        // Never fast-path a fragment, OSC, DCS, query or unknown CSI.
        let mut ops = Vec::new();
        let mut plan = cfg!(target_os = "macos")
            && matches!(self.parser, Text)
            && data.len() <= DIRECT_BYTES
            && !data.is_empty();
        let mut run = 0i32;
        let mut csi = 0;
        let mut span = 0;
        let mut prefix = 0;
        let mut chars = data.chars();
        loop {
            // Once activity is certain, normal text cannot affect the
            // result or the punctuation carry. Skip to ESC or a possible
            // UTF-8 C1 control, preserving parser state across reads.
            if !plan && active && matches!(self.parser, Text) {
                let rest = chars.as_str();
                let Some(next) = rest.as_bytes().iter().position(|&b| b == 0x1b || b == 0xc2)
                else {
                    break;
                };
                chars = rest[next..].chars();
            }
            let Some(c) = chars.next() else {
                break;
            };
            if plan {
                match (self.parser, c) {
                    (Text, '\x1b' | '\r' | '\n' | '\t' | '\x08') => {
                        if run > 0 {
                            ops.push(run);
                            run = 0;
                        }
                        if c != '\x1b' {
                            ops.push(-(c as i32));
                        }
                    }
                    (Text, ch) if !ch.is_control() && ch != '\u{feff}' => run += 1,
                    (Escape, '[') => {
                        csi = ops.len();
                        ops.extend([0, 0, 1, 0]);
                        span = 2;
                        prefix = 0;
                    }
                    (Csi, '?') if span == 2 => {
                        // xterm dispatches DEC private modes with the prefix
                        // packed into the high byte of the CSI identifier.
                        prefix = ('?' as i32) << 8;
                        span += 1;
                    }
                    (Csi, '0'..='9') => {
                        span += 1;
                        let n = ops.last_mut().unwrap();
                        *n = *n * 10 + c as i32 - '0' as i32;
                        plan = *n < 65536;
                    }
                    (Csi, ';') => {
                        span += 1;
                        ops[csi + 2] += 1;
                        ops.push(0);
                        plan = ops[csi + 2] <= 32;
                    }
                    (Csi, '@'..='H' | 'J'..='M' | 'P' | 'S' | 'T' | 'X' | 'm' | 'h' | 'l')
                        if prefix == 0 || matches!(c, 'h' | 'l') =>
                    {
                        ops[csi] = -(prefix | c as i32);
                        ops[csi + 1] = span + 1;
                    }
                    _ => plan = false,
                }
                // Do not inflate escape-heavy traffic or keep large scratch buffers.
                plan &= ops.len() <= 4096 && ops.len() <= data.len() / 4 + 8;
            }
            self.parser = match (self.parser, c) {
                (_, '\x18' | '\x1a') => Text,
                (String | StringEscape, '\x07' | '\u{9c}') | (StringEscape, '\\') => Text,
                (String | StringEscape, '\x1b') => StringEscape,
                (String | StringEscape, _) => String,
                (_, '\x1b') => Escape,
                (Escape, '[') | (_, '\u{9b}') => Csi,
                (Escape, ']' | 'P' | '^' | '_' | 'X') | (_, '\u{90}' | '\u{9d}') => String,
                (Csi, '@'..='~') => Text,
                (Csi, _) => Csi,
                (Escape, ' '..='/') => Escape,
                (Escape, _) => Text,
                (Text, ch) => {
                    if !ch.is_whitespace() && !ch.is_control() && ch != '\u{feff}' {
                        active |= self.punctuation
                            || ch.is_ascii_alphanumeric()
                            || matches!(ch as u32, 0x2800..=0x28ff | 0x25d0..=0x25d3 | 0x25f0..=0x25f7 | 0x2720..=0x274f);
                        self.punctuation = !active;
                    }
                    Text
                }
            };
        }
        self.ops = if plan && matches!(self.parser, Text) {
            if run > 0 {
                ops.push(run);
            }
            Some(ops)
        } else {
            None
        };
        active
    }
}

pub static DISPATCH_BYTES: AtomicU64 = AtomicU64::new(0);
pub static TRANSITIONS: AtomicU64 = AtomicU64::new(0);
pub static PREPARED: AtomicU64 = AtomicU64::new(0);
pub static COLD: AtomicU64 = AtomicU64::new(0);
pub static PTY_BYTES: AtomicU64 = AtomicU64::new(0);
pub static OUTPUT_WAITS: AtomicU64 = AtomicU64::new(0);
pub static BINARY_BYTES: AtomicU64 = AtomicU64::new(0);
pub static IPC_BATCHES: AtomicU64 = AtomicU64::new(0);
pub static IPC_BYTES: AtomicU64 = AtomicU64::new(0);
pub static MOTIONS: AtomicU64 = AtomicU64::new(0);
pub static OCCLUDED: AtomicU64 = AtomicU64::new(0);
pub static DIRTY_ROWS: AtomicU64 = AtomicU64::new(0);
pub static VNC_UPLOAD_BYTES: AtomicU64 = AtomicU64::new(0);
pub static VNC_DECODED: AtomicU64 = AtomicU64::new(0);
pub static VNC_FALLBACK: AtomicU64 = AtomicU64::new(0);

// Log-free histograms with 0.25 ms buckets up to 64 ms and an overflow bin.
pub struct Timings([AtomicU64; 257]);
impl Timings {
    const fn new() -> Self {
        Self([const { AtomicU64::new(0) }; 257])
    }
    pub fn record(&self, elapsed: Duration) {
        let i = (elapsed.as_micros() / 250).min(256);
        self.0[i as usize].fetch_add(1, Relaxed);
    }
    fn summary(&self) -> Summary {
        let bins = self.0.each_ref().map(|n| n.load(Relaxed));
        let count = bins.iter().sum::<u64>();
        let percentile = |p| {
            if count == 0 {
                return 0.;
            }
            let mut sum = 0;
            let index = bins
                .iter()
                .position(|v| {
                    sum += v;
                    sum * 100 >= count * p
                })
                .unwrap_or(256);
            (index + 1) as f64 / 4.
        };
        Summary {
            count,
            median_ms: percentile(50),
            p95_ms: percentile(95),
            over_budget: bins[67..].iter().sum(),
        }
    }
}
pub static ACTIVATION: Timings = Timings::new();
pub static TAB_FOCUS: Timings = Timings::new();
pub static PROJECT_FOCUS: Timings = Timings::new();
pub static PARSE: Timings = Timings::new();
pub static ENCODE: Timings = Timings::new();
pub static RASTER: Timings = Timings::new();
pub static GPU: Timings = Timings::new();
pub static PRESENT: Timings = Timings::new();
pub static INPUT: Timings = Timings::new();

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    count: u64,
    median_ms: f64,
    p95_ms: f64,
    #[serde(rename = "over16ms")]
    over_budget: u64,
}

#[cfg(target_os = "macos")]
#[no_mangle]
extern "C" fn ac_sample(kind: i32, seconds: f64) {
    if !(0.0..3600.).contains(&seconds) {
        return;
    }
    match kind {
        0 => &ENCODE,
        1 => &GPU,
        2 => &PRESENT,
        3 => &RASTER,
        _ => return,
    }
    .record(Duration::from_secs_f64(seconds));
}

#[cfg(target_os = "macos")]
fn process_usage() -> (Option<u64>, Option<f64>) {
    extern "C" {
        fn ac_process(resident: *mut u64, cpu: *mut f64);
    }
    let (mut resident, mut cpu) = (0, 0.);
    unsafe {
        ac_process(&mut resident, &mut cpu);
    }
    (Some(resident), Some(cpu))
}
#[cfg(not(target_os = "macos"))]
fn process_usage() -> (Option<u64>, Option<f64>) {
    (None, None)
}

#[tauri::command]
pub fn workspace_metrics(
    webview: tauri::Webview,
    state: tauri::State<'_, crate::pty::AppState>,
) -> Result<serde_json::Value, String> {
    if webview.label() != "main" {
        return Err("Workspace unavailable".into());
    }
    let (resident, cpu) = process_usage();
    Ok(serde_json::json!({
        "prepared": PREPARED.load(Relaxed), "cold": COLD.load(Relaxed),
        "dispatchBytes": DISPATCH_BYTES.load(Relaxed),
        "transitions": TRANSITIONS.load(Relaxed),
        "residentBytes": resident, "cpuSeconds": cpu,
        "sessions": state.workspace_counts(),
        "ptyBytes": PTY_BYTES.load(Relaxed), "ipcBatches": IPC_BATCHES.load(Relaxed),
        "binaryBytes": BINARY_BYTES.load(Relaxed), "outputWaits": OUTPUT_WAITS.load(Relaxed),
        "ipcBytes": IPC_BYTES.load(Relaxed), "motionUpdates": MOTIONS.load(Relaxed),
        "occluded": OCCLUDED.load(Relaxed), "dirtyRows": DIRTY_ROWS.load(Relaxed),
        "vncUploadBytes": VNC_UPLOAD_BYTES.load(Relaxed), "vncDecoded": VNC_DECODED.load(Relaxed),
        "vncFallback": VNC_FALLBACK.load(Relaxed), "parse": PARSE.summary(),
        "tabFocus": TAB_FOCUS.summary(), "projectFocus": PROJECT_FOCUS.summary(),
        "raster": RASTER.summary(),
        "activation": ACTIVATION.summary(), "encode": ENCODE.summary(), "gpu": GPU.summary(), "present": PRESENT.summary(), "input": INPUT.summary(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn idle_deadline_only_emits_edges_and_ignores_stale_registration() {
        let mut m = Monitor::default();
        let now = Instant::now();
        let tick = |n| now + Duration::from_millis(n);
        m.watch(2, Some(2000));
        m.watch(1, None);
        m.resized(now);
        assert!(m.update(tick(800), true, true).1.is_none());
        assert!(m.update(tick(901), true, false).1.is_none());
        assert!(m.update(tick(902), true, true).1.unwrap().working);
        assert!(m.update(tick(2100), true, false).1.is_none());
        assert!(m.update(tick(4000), false, false).1.is_none());
        assert_eq!(
            m.update(tick(4100), false, false).1.unwrap(),
            Transition {
                revision: 2,
                working: false,
                duration_ms: 3198
            }
        );
        assert!(m.deadline().is_none());
        assert!(m.update(tick(4200), false, true).1.is_none());
        m.watch(3, None);
        assert!(!m.update(tick(4500), true, true).0);
    }

    #[test]
    fn prompts_do_not_match_substrings_or_old_rows() {
        for text in [
            "Allow this change?",
            "❯ 1. Yes",
            "Waiting for your input",
            "[Y/n]",
            "press enter",
        ] {
            assert!(classify(["──", "", text].into_iter().map(str::to_string)).needs_input);
        }
        assert!(!classify(["unconfirmed", "approved"].into_iter().map(str::to_string)).needs_input);
        assert!(
            !classify((0..16).map(|i| if i == 15 { "Approve" } else { "done" }.to_owned()))
                .needs_input
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn native_dispatch_preserves_scalar_counts_and_protocol_boundaries() {
        let mut a = Activity::default();
        a.observe("hi🚀\r\n\x1b[31mred\x1b[m");
        assert_eq!(
            a.ops.unwrap(),
            [3, -13, -10, -109, 5, 1, 31, 3, -109, 3, 1, 0]
        );
        let mut a = Activity::default();
        for part in [
            "\x1b[3",
            "1m",
            "\x1b]52;c;",
            "hello",
            "\x07",
            "\x1b[?6n",
            "\x1b[6n",
            "\x1b[65536A",
            "\u{9b}1m",
            "\x1b[1:2m",
        ] {
            a.observe(part);
            assert!(a.ops.is_none(), "{part:?}");
        }
        a.observe("\x1b[?25lworking\x1b[?25h");
        assert_eq!(
            a.ops.as_deref().unwrap(),
            [-16236, 6, 1, 25, 7, -16232, 6, 1, 25]
        );
        a.observe("done");
        assert_eq!(a.ops.unwrap(), [4]);
    }

    #[test]
    fn large_activity_batches_still_detect_incomplete_controls() {
        let mut a = Activity::default();
        for start in ["\x1b]", "\u{9d}", "\x1bP", "\u{90}"] {
            assert!(a.observe(&format!(
                "{}©🚀{start}title",
                "long log line\r\n".repeat(4096)
            )));
            assert!(a.ops.is_none());
            assert!(!a.observe("still metadata\x1b"));
            assert!(!a.observe("\\"));
        }
        assert!(a.observe(&format!("{}\x1b[34;", "hello".repeat(4000))));
        assert!(!a.observe("1m"));
        assert!(!a.observe("."));
        assert!(a.observe("."));
    }

    #[test]
    fn activity_survives_fragmented_terminal_sequences() {
        let mut a = Activity::default();
        for part in [
            "\x1b[3",
            "2m\x1b]52;c;Y",
            "WJj\x1b",
            "\\\x1b[2J\r\n",
            "\x1bPqfoobar\x1b\\",
        ] {
            assert!(!a.observe(part));
        }
        assert!(a.observe("⠗"));
        assert!(a.observe("working"));
        assert!(!a.observe(" \t\x1b[1;1H"));
        assert!(a.observe("完成"));
    }
    #[test]
    fn promotion_interrupts_a_trailing_batch_without_keeping_the_emitter_alive() {
        let schedule = Schedule::default();
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let tx = Arc::new(tx);
        schedule.bind_output(&tx);
        schedule.set(3);
        schedule.set(2);
        assert!(rx.try_recv().is_err());
        schedule.set(1);
        assert_eq!(rx.try_recv().unwrap(), "");
        tx.send("pending".into()).unwrap();
        schedule.set(0);
        assert_eq!(rx.try_recv().unwrap(), "pending");
        schedule.set(0);
        assert!(rx.try_recv().is_err());
        drop(tx);
        assert!(rx.recv().is_err());
    }

    #[test]
    fn deadlines_and_histograms() {
        let p = Schedule::default();
        let intervals = [0, 1, 2, 3].map(|i| {
            p.set(i);
            p.interval()
        });
        assert!(intervals.windows(2).all(|a| a[0] < a[1]));
        let h = Timings::new();
        assert_eq!(h.summary().count, 0);
        for _ in 0..95 {
            h.record(Duration::from_micros(990));
        }
        for _ in 0..5 {
            h.record(Duration::from_secs(2));
        }
        assert_eq!(h.summary().p95_ms, 1.);
        assert_eq!(h.summary().over_budget, 5);
    }
}
