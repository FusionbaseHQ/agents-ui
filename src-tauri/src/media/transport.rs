//! Public commands describe intent. The player on the main queue resolves
//! the intent against its current clock and the asset's presentation index.
use super::Index;
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Clone, Copy, Debug, Serialize)]
pub struct Settings {
    pub volume: f32,
    pub muted: bool,
    pub speed: f32,
    pub repeat: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            volume: 1.,
            muted: false,
            speed: 1.,
            repeat: false,
        }
    }
}

impl Settings {
    pub fn valid(self) -> bool {
        (0.25..=4.).contains(&self.speed) && (0.0..=1.).contains(&self.volume)
    }
}

#[derive(Deserialize, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Command {
    Toggle,
    Pause,
    Scrub { time: f64 },
    Seek { time: f64 },
    Timecode { time: f64 },
    Skip { seconds: f64 },
    Step { direction: i32 },
    Frame { number: usize },
    Settings { value: Settings },
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Target {
    // The UI reports a presentation timestamp. Seek just inside that
    // sample so timebase rounding never selects the preceding picture.
    pub time: f64,
    pub seek: f64,
}

impl Target {
    // A thumbnail only needs the frame. A transport seek must also keep
    // the audio position inside it. A screen recording can hold the very
    // same picture for several seconds while someone is speaking.
    pub fn timeline(time: f64, duration: f64, index: Option<&Index>, typed: bool) -> Self {
        let time = time.clamp(0., duration);
        let raw = Self { time, seek: time };
        let Some(ix) = index else { return raw };
        let Some(n) = ix.visible(time, duration) else {
            return raw;
        };

        // A displayed timecode has millisecond precision. For example
        // 00:00.033 denotes the 33.366… ms frame at 30000/1001 fps.
        // Only resolve that ambiguity for typed, millisecond-aligned
        // jumps. A pointer just before a boundary is still in frame n.
        if typed
            && n + 1 < ix.count()
            && ((ix.at(n + 1) * 1000.).round() - time * 1000.).abs() < 1e-6
        {
            return Self::frame(n + 1, duration, ix);
        }
        let frame = Self::frame(n, duration, ix);
        if time <= frame.seek {
            return frame;
        }
        let end = ix.at(n + 1).min(duration);
        let inset = ((end - frame.time).max(0.) / 3.).min(0.002);
        Self {
            time,
            seek: time.min(end - inset),
        }
    }

    pub fn at(time: f64, duration: f64, index: Option<&Index>) -> Self {
        let t = time.clamp(0., duration);
        if let Some(ix) = index {
            if let Some(frame) = ix.visible(t, duration) {
                return Self::frame(frame, duration, ix);
            }
        }
        Self { time: t, seek: t }
    }

    pub fn frame(n: usize, duration: f64, ix: &Index) -> Self {
        let n = n.min(ix.frame((duration - 0.000001).max(0.)));
        let time = ix.at(n).min(duration);
        let span = (ix.at(n + 1).min(duration) - time).max(0.);
        Self {
            time,
            seek: if time == 0. {
                0.
            } else {
                time + (span / 3.).min(0.002)
            },
        }
    }

    pub fn step(direction: i32, time: f64, duration: f64, ix: &Index) -> Self {
        let n = ix.visible(time, duration).map_or_else(
            || {
                if time < ix.at(0) {
                    -1
                } else {
                    ix.count() as i32
                }
            },
            |n| n as i32,
        );
        Self::frame((n + direction.signum()).max(0) as usize, duration, ix)
    }
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub revision: u64,
    pub ready: bool,
    pub time: f64,
    pub duration: f64,
    pub playing: bool,
    pub waiting: bool,
    pub seeking: bool,
    pub ended: bool,
    pub width: u32,
    pub height: u32,
    pub frame: Option<usize>,
    pub upcoming: Vec<f64>,
    pub frame_count: Option<usize>,
    pub fps: Option<f64>,
    pub can_step: bool,
    pub settings: Settings,
    pub fetched: u64,
    pub reads: u64,
    pub hits: u64,
    pub buffered: Vec<[f64; 2]>,
    pub error: Option<String>,
}
