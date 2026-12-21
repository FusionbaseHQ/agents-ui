use super::super::{transport::Settings, Result, Session};
use super::loader::AgentsMediaLoader;
use super::platform::{failure, on_main, Object, Time};
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool};
use objc2::{class, msg_send};
use objc2_foundation::{NSSize, NSString};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;

#[link(name = "VideoToolbox", kind = "framework")]
extern "C" {
    fn VTRegisterSupplementalVideoDecoderIfAvailable(codec: u32);
}

#[link(name = "AVFoundation", kind = "framework")]
extern "C" {
    static AVPlayerItemDidPlayToEndTimeNotification: &'static NSString;
    static AVPlayerItemFailedToPlayToEndTimeNotification: &'static NSString;
}

// Packetized audio can finish before its advertised container duration.
// Follow the item's own end signal, including runs at a non-unit rate.
struct Completion {
    result: Arc<AtomicU8>,
    observers: Vec<Object>,
}

impl Completion {
    fn watch(item: &AnyObject) -> Self {
        let mut completion = Self {
            result: Arc::default(),
            observers: Vec::new(),
        };
        unsafe {
            let center: Object = msg_send![class!(NSNotificationCenter), defaultCenter];
            for (name, value) in [
                (AVPlayerItemDidPlayToEndTimeNotification, 1u8),
                (AVPlayerItemFailedToPlayToEndTimeNotification, 2u8),
            ] {
                let signal = completion.result.clone();
                let block =
                    RcBlock::new(move |_: *mut AnyObject| signal.store(value, Ordering::Release));
                let observer: Object = msg_send![&*center,addObserverForName:name,object:item,
                    queue:std::ptr::null::<AnyObject>(),usingBlock:&*block];
                completion.observers.push(observer);
            }
        }
        completion
    }
}

impl Drop for Completion {
    fn drop(&mut self) {
        let _ = super::platform::guarded(|| unsafe {
            let center: Object = msg_send![class!(NSNotificationCenter), defaultCenter];
            for observer in &self.observers {
                let _: () = msg_send![&*center,removeObserver:&**observer];
            }
        });
    }
}

pub(super) struct Decoder {
    completion: Completion,
    audio_duration: Option<f64>,
    pub asset: Object,
    pub player: Object,
    item: Object,
    // AVAssetResourceLoader holds a weak reference to its delegate.
    _loader: Retained<AgentsMediaLoader>,
}

#[derive(Default, Debug)]
pub(super) struct Clock {
    pub time: f64,
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    pub stepping: bool,
    pub playing: bool,
    pub waiting: bool,
    pub ended: bool,
}

impl Decoder {
    // All AVPlayer and AVPlayerItem messages run on the main queue.
    pub fn new(id: &str, stream: Arc<Session>, settings: Settings) -> Result<Self> {
        static DECODERS: std::sync::Once = std::sync::Once::new();
        DECODERS.call_once(|| unsafe {
            VTRegisterSupplementalVideoDecoderIfAvailable(u32::from_be_bytes(*b"vp09"));
        });
        let audio_duration = stream.audio_duration;
        let (asset, loader) = AgentsMediaLoader::create(id, stream)?;
        unsafe {
            let item: Object = msg_send![class!(AVPlayerItem), playerItemWithAsset:&*asset];
            // The Rust cache also reads ahead. Keep the receiver's own
            // buffering small so a pause or skip does not waste both.
            let _: () = msg_send![&*item, setPreferredForwardBufferDuration: 0.65f64];
            let player: Object = msg_send![class!(AVPlayer), playerWithPlayerItem:&*item];
            let _: () = msg_send![&*player, setAllowsExternalPlayback: Bool::NO];
            let result = Self {
                completion: Completion::watch(&item),
                audio_duration,
                asset,
                player,
                item,
                _loader: loader,
            };
            result.audio(settings);
            Ok(result)
        }
    }

    pub fn audio(&self, settings: Settings) {
        unsafe {
            let _: () = msg_send![&*self.player, setMuted:Bool::new(settings.muted)];
            let _: () = msg_send![&*self.player, setVolume:settings.volume];
        }
    }

    pub fn clock(&self) -> Result<Clock> {
        unsafe {
            let status: isize = msg_send![&*self.item, status];
            if status == 2 {
                return Err(failure(&self.item));
            }
            let status: isize = msg_send![&*self.player, status];
            if status == 2 {
                return Err(failure(&self.player));
            }
            let size: NSSize = msg_send![&*self.item, presentationSize];
            let duration: Time = msg_send![&*self.item, duration];
            let time: Time = msg_send![&*self.item, currentTime];
            let control: isize = msg_send![&*self.player, timeControlStatus];
            let forward: Bool = msg_send![&*self.item, canStepForward];
            let back: Bool = msg_send![&*self.item, canStepBackward];
            let completion = self.completion.result.load(Ordering::Acquire);
            if completion == 2 {
                return Err(failure(&self.item));
            }
            let mut duration = if status == 1 {
                duration.seconds().unwrap_or_default().max(0.)
            } else {
                0.
            };
            if size.width == 0. && duration > 0. {
                if let Some(exact) = self
                    .audio_duration
                    .filter(|t| (0.5..2.).contains(&(*t / duration)))
                {
                    duration = exact;
                }
            }
            Ok(Clock {
                ended: completion == 1,
                time: time.seconds().unwrap_or_default().max(0.),
                duration,
                width: size.width.round() as u32,
                height: size.height.round() as u32,
                stepping: forward.as_bool() && back.as_bool(),
                playing: control == 2,
                waiting: control == 1,
            })
        }
    }

    pub fn prime(&self, rate: f32) {
        // AVPlayer only accepts a preroll on a ready, paused item.
        unsafe {
            let status: isize = msg_send![&*self.player, status];
            let current: f32 = msg_send![&*self.player, rate];
            if status == 1 && current == 0. {
                let noop = RcBlock::new(move |_: Bool| {});
                let _: () = msg_send![&*self.player,prerollAtRate:rate,completionHandler:&*noop];
            }
        }
    }

    pub fn pause(&self) {
        unsafe {
            let _: () = msg_send![&*self.player, pause];
        }
    }

    pub fn play(&self, rate: f32) {
        unsafe {
            let _: () = msg_send![&*self.player, setRate:rate];
        }
    }

    pub fn seek(&self, id: String, token: u64, seconds: f64) {
        self.completion.result.store(0, Ordering::Release);
        let done = RcBlock::new(move |finished: Bool| {
            let id = id.clone();
            on_main(move || super::seek_complete(id, token, finished.as_bool()));
        });
        unsafe {
            let _: () = msg_send![&*self.player, seekToTime: Time::from_seconds(seconds),
                toleranceBefore: Time::ZERO, toleranceAfter: Time::ZERO, completionHandler: &*done];
        }
    }

    pub fn stop(&self) {
        self.pause();
        unsafe {
            let _: () = msg_send![&*self.item, cancelPendingSeeks];
            let _: () = msg_send![&*self.player, replaceCurrentItemWithPlayerItem:std::ptr::null::<AnyObject>()];
            let _: () = msg_send![&*self.asset, cancelLoading];
        }
    }
}

// SAFETY: this wrapper is created exclusively from the immutable AVURLAsset
// above. Its single retained reference is transferred to a blocking worker
// to inspect sample tables. The cursor is created and consumed on that
// worker. No AVPlayer, delegate or view ever crosses a thread boundary.
pub(super) struct SampleReader(Object);
unsafe impl Send for SampleReader {}

impl Decoder {
    pub fn samples(&self) -> SampleReader {
        SampleReader(self.asset.clone())
    }
}

impl SampleReader {
    pub fn step(self, at: f64, count: i64) -> Result<super::super::transport::Target> {
        super::platform::guarded(|| unsafe {
            let video = NSString::from_str("vide");
            let tracks: Object = msg_send![&*self.0,tracksWithMediaType:&*video];
            let track: Option<Object> = msg_send![&*tracks, firstObject];
            let track = track.ok_or("No video track is available.")?;
            let cursor: Option<Object> =
                msg_send![&*track,makeSampleCursorWithPresentationTimeStamp:Time::from_seconds(at)];
            let cursor = cursor.ok_or("This track cannot be stepped precisely.")?;
            let _: i64 = msg_send![&*cursor,stepInPresentationOrderByCount:count];
            let pts: Time = msg_send![&*cursor, presentationTimeStamp];
            let d: Time = msg_send![&*cursor, currentSampleDuration];
            let time = pts.seconds().ok_or("Invalid video sample time.")?.max(0.);
            let seek = time + (d.seconds().unwrap_or(0.003) / 3.).clamp(0., 0.002);
            Ok(super::super::transport::Target { time, seek })
        })?
    }
}
