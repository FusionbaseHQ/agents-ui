use super::super::{
    media_activity,
    transport::{Command, Settings, Snapshot, Target},
    Index, Result, Session,
};
use super::decoder::{Clock, Decoder};
use super::image::Generator;
use super::platform::on_main;
use super::previews::Previews;
use super::view::View;
use std::sync::{atomic::Ordering, Arc};
use std::time::{Duration, Instant};

pub(super) struct Player {
    pub id: String,
    pub revision: u64,
    pub stream: Arc<Session>,
    pub decoder: Decoder,
    pub view: Option<View>,
    pub previews: Previews,
    pub captures: std::collections::HashMap<u64, Generator>,
    notify: Box<dyn Fn(Snapshot)>,
    clock: Clock,
    settings: Settings,
    playing: bool,
    ended: bool,
    scrub: Option<Target>,
    seek: Option<(u64, Target, Instant)>,
    queued: Option<Target>,
    seek_id: u64,
    restore: f64,
    timer: bool,
    interrupted: bool,
    primed: bool,
    since: Instant,
    ready_at: Option<Instant>,
    cursor: Option<(u64, Instant)>,
    cursor_id: u64,
    more_steps: i64,
    error: Option<String>,
    cached: Vec<[f64; 2]>,
    buffer_stamp: Option<(u64, Instant)>,
}

impl Player {
    pub fn new(
        id: String,
        stream: Arc<Session>,
        settings: Settings,
        time: f64,
        notify: Box<dyn Fn(Snapshot)>,
    ) -> Result<Self> {
        let decoder = Decoder::new(&id, stream.clone(), settings)?;
        Ok(Self {
            previews: Previews::new(&id),
            id,
            stream,
            decoder,
            revision: 0,
            view: None,
            captures: Default::default(),
            notify,
            clock: Clock::default(),
            settings,
            playing: false,
            ended: false,
            scrub: None,
            seek: None,
            queued: None,
            seek_id: 0,
            restore: time.max(0.),
            timer: false,
            interrupted: false,
            primed: false,
            since: Instant::now(),
            ready_at: None,
            cursor: None,
            cursor_id: 0,
            more_steps: 0,
            error: None,
            cached: Vec::new(),
            buffer_stamp: None,
        })
    }

    fn index(&self) -> Option<&Index> {
        self.stream.asset.index.get().and_then(Option::as_ref)
    }

    fn target(&self) -> Option<Target> {
        self.scrub.or(self.queued).or(self.seek.map(|s| s.1))
    }

    pub fn position(&self) -> f64 {
        if self.ended {
            return self.clock.duration;
        }
        self.target()
            .map_or_else(|| self.clock.time.min(self.clock.duration), |p| p.time)
    }

    fn hint(&self, playing: bool, seeking: bool) {
        media_activity(
            &self.stream,
            playing,
            seeking,
            self.position(),
            self.clock.duration,
            self.settings.speed as f64,
        );
    }

    fn hold(&mut self) {
        if self.clock.playing || self.clock.waiting {
            // A pause during the first frame of a replay can interrupt
            // preroll. Prime the next exact seek so variable-rate tracks
            // don't wait indefinitely for the rendering pipeline.
            self.interrupted = self.clock.width > 0 && self.clock.time < 0.1;
            self.decoder.pause();
        }
    }

    fn run(&mut self) {
        if self.playing && self.target().is_none() {
            self.ended = false;
            self.interrupted = false;
            self.decoder.play(self.settings.speed);
            self.hint(true, false);
        } else {
            self.hold();
            self.hint(false, false);
        }
    }

    fn submit(&mut self, target: Target) {
        self.previews.end();
        self.scrub = None;
        self.ended = false;
        // Keep only the last requested frame. A long cold seek may be
        // superseded, but a burst of keystrokes does not flood the decoder.
        if self
            .seek
            .is_some_and(|s| s.2.elapsed() < Duration::from_millis(220))
        {
            self.queued = Some(target);
            return;
        }
        self.hold();
        self.queued = None;
        self.seek_id = self.seek_id.wrapping_add(1);
        self.seek = Some((self.seek_id, target, Instant::now()));
        self.hint(false, true);
        self.decoder
            .seek(self.id.clone(), self.seek_id, target.seek);
        self.primed = std::mem::take(&mut self.interrupted);
        if self.primed {
            self.decoder.prime(self.settings.speed);
        }
    }

    pub fn seek_complete(&mut self, token: u64, ok: bool) {
        if self.seek.map(|s| s.0) != Some(token) {
            return;
        }
        self.seek = None;
        if self.scrub.is_some() {
            return;
        }
        if let Some(target) = self.queued.take() {
            self.submit(target);
        } else {
            if let Some(view) = &self.view {
                view.display(None);
            }
            if !ok {
                self.playing = false;
                self.error = Some("The decoder could not complete this seek.".into());
            }
            self.run();
        }
        self.refresh();
    }

    pub fn control(&mut self, cmd: Command) {
        if self.error.is_some() {
            return;
        }
        if !matches!(cmd, Command::Step { .. } | Command::Settings { .. }) {
            self.cursor = None;
            self.more_steps = 0;
        }
        if let Ok(now) = self.decoder.clock() {
            self.clock = now;
        }
        let duration = self.clock.duration;
        let time = self.position();
        match cmd {
            Command::Toggle => {
                self.playing = !self.playing;
                if self.playing && self.ended {
                    self.submit(Target::at(0., duration, self.index()));
                } else {
                    self.run();
                }
            }
            Command::Pause => {
                self.playing = false;
                if let Some(t) = self.scrub {
                    self.submit(t);
                }
                self.run();
            }
            Command::Settings { value } if value.valid() => {
                let speed = value.speed != self.settings.speed;
                self.settings = value;
                self.decoder.audio(value);
                if speed {
                    self.run();
                }
            }
            Command::Scrub { time: t } if t.is_finite() && duration > 0. => {
                if self.scrub.is_none() {
                    self.hold();
                    self.queued = None;
                    self.hint(false, false);
                }
                let target = Target::at(t, duration, self.index());
                if self.scrub == Some(target) {
                    (self.notify)(self.snapshot());
                    return;
                }
                let delta = self.scrub.map_or(0., |p| target.time - p.time);
                self.scrub = Some(target);
                self.ended = false;
                if let Some(view) = &self.view {
                    if self.clock.width > 0 {
                        let hits = self.previews.hits;
                        self.previews.request(&self.decoder.asset, view, target);
                        if hits == self.previews.hits {
                            self.stream.preview(target.time, delta);
                        }
                    }
                }
                // The UI can move the thumb immediately. Only the native
                // index knows the exact frame number at a variable rate.
                (self.notify)(self.snapshot());
                return;
            }
            Command::Seek { time } | Command::Timecode { time }
                if time.is_finite() && duration > 0. =>
            {
                let typed = matches!(cmd, Command::Timecode { .. });
                self.submit(Target::timeline(time, duration, self.index(), typed));
            }
            Command::Skip { seconds } if seconds.is_finite() && duration > 0. => {
                self.submit(Target::timeline(
                    time + seconds,
                    duration,
                    self.index(),
                    false,
                ));
            }
            Command::Frame { number } if duration > 0. => {
                self.playing = false;
                if let Some(index) = self.index() {
                    self.submit(Target::frame(number.saturating_sub(1), duration, index));
                }
            }
            Command::Step { direction }
                if duration > 0. && self.clock.width > 0 && direction != 0 =>
            {
                self.playing = false;
                if let Some(index) = self.index() {
                    self.submit(Target::step(direction, time, duration, index));
                } else if self.clock.stepping {
                    self.ended = false;
                    self.run();
                    let delta = i64::from(direction.signum());
                    if self.cursor.is_some() {
                        self.more_steps = (self.more_steps + delta).clamp(-1000, 1000);
                    } else {
                        self.walk(time, delta);
                    }
                }
            }
            _ => return,
        }
        self.refresh();
    }

    // A fragmented movie may have no global sample table. Resolve only
    // the requested neighbors, in presentation order. The sample cursor
    // can require remote metadata and must never block the main queue.
    fn walk(&mut self, at: f64, count: i64) {
        let reader = self.decoder.samples();
        let id = self.id.clone();
        self.cursor_id = self.cursor_id.wrapping_add(1);
        let token = self.cursor_id;
        self.cursor = Some((token, Instant::now()));
        tauri::async_runtime::spawn_blocking(move || {
            let result = reader.step(at, count);
            on_main(move || {
                super::with_player(&id, |player| {
                    if player.cursor.map(|p| p.0) != Some(token) {
                        return;
                    }
                    player.cursor = None;
                    let more = std::mem::take(&mut player.more_steps);
                    match result {
                        Ok(target) if more != 0 => player.walk(target.seek, more),
                        Ok(target) => player.submit(target),
                        Err(error) => player.error = Some(error),
                    }
                    player.refresh();
                })
            });
        });
    }

    fn schedule(&mut self, ms: u64) {
        if self.timer {
            return;
        }
        self.timer = true;
        let id = self.id.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            on_main(move || {
                super::with_player(&id, |player| {
                    player.timer = false;
                    player.refresh();
                })
            });
        });
    }

    pub fn refresh(&mut self) {
        if self.stream.closed.load(Ordering::Acquire) {
            return;
        }
        if let Err(e) = self.stream.check() {
            self.error = Some(e);
        }
        match self.decoder.clock() {
            Ok(clock) => self.clock = clock,
            Err(e) => self.error = Some(self.stream.error.lock().unwrap().clone().unwrap_or(e)),
        }
        let duration = self.clock.duration;
        if self
            .cursor
            .is_some_and(|(_, at)| at.elapsed() > Duration::from_secs(30))
        {
            self.cursor = None;
            self.error = Some("The video frame request timed out.".into());
        }
        if duration > 0.
            && self.clock.width == 0
            && self.index().is_some()
            && !self.loading_picture()
        {
            self.error = Some("This file has a video track that macOS cannot display.".into());
        }
        if duration == 0. && self.since.elapsed() > Duration::from_secs(40) {
            self.error = Some("The decoder could not load media metadata.".to_owned());
        }
        if let Some((_, target, at)) = self.seek {
            if at.elapsed() > Duration::from_secs(30) {
                self.error = Some("Seeking timed out. Check the connection and retry.".into());
            } else if at.elapsed() >= Duration::from_millis(220) {
                if let Some(t) = self.queued.take() {
                    self.submit(t);
                } else if !self.primed
                    && self.clock.width > 0
                    && !self.clock.waiting
                    && (self.clock.time - target.seek).abs() < 0.001
                {
                    self.primed = true;
                    self.decoder.prime(self.settings.speed);
                }
            }
        }
        if self.error.is_some() {
            self.playing = false;
            self.decoder.pause();
            self.hint(false, false);
        } else if duration > 0. {
            self.ready_at.get_or_insert_with(Instant::now);
            if self.restore > 0. {
                let t = std::mem::take(&mut self.restore);
                if t < duration {
                    self.submit(Target::timeline(t, duration, self.index(), false));
                }
            }
            if self.playing
                && self.target().is_none()
                && !self.clock.playing
                && !self.clock.waiting
                && (self.clock.ended || self.clock.time >= duration - 0.002)
            {
                if self.settings.repeat {
                    self.submit(Target::at(0., duration, self.index()));
                } else {
                    self.ended = true;
                    self.playing = false;
                    self.hint(false, false);
                }
            }
        }
        let reading = self.stream.asset.bytes.reads.load(Ordering::Relaxed);
        let horizon = if self.stream.asset.bytes.remote
            && self.playing
            && self.target().is_none()
            && self.clock.playing
            && !self.clock.waiting
        {
            self.index().map_or(0, |ix| {
                ix.horizon(self.clock.time, self.settings.speed as f64)
            })
        } else {
            0
        };
        self.stream
            .activity
            .horizon
            .store(horizon, Ordering::Relaxed);
        if self.stream.asset.bytes.remote
            && self.index().is_some()
            && self.buffer_stamp.is_none_or(|(reads, at)| {
                at.elapsed() >= Duration::from_secs(2)
                    || (reading != reads && at.elapsed() >= Duration::from_millis(300))
            })
        {
            // A long all-intra movie can have many independent ranges.
            // Keep both the cache walk and the time mapping off AppKit.
            let stamp = Some((reading, Instant::now()));
            self.buffer_stamp = stamp;
            let asset = self.stream.asset.clone();
            let id = self.id.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let Some(Some(index)) = asset.index.get() else {
                    return;
                };
                let ranges = index.buffered(&asset.bytes.ranges(), asset.bytes.size);
                on_main(move || {
                    super::with_player(&id, |player| {
                        if player.buffer_stamp != stamp || player.cached == ranges {
                            return;
                        }
                        player.cached = ranges;
                        if !player.playing && player.target().is_none() {
                            (player.notify)(player.snapshot());
                        }
                    })
                });
            });
        }
        if self.error.is_none() {
            if duration == 0.
                || self.loading_picture()
                || self.seek.is_some()
                || self.cursor.is_some()
            {
                self.schedule(48);
            } else if self.playing && self.scrub.is_none() {
                self.schedule(100);
            }
        }
        (self.notify)(self.snapshot());
    }

    fn loading_picture(&self) -> bool {
        self.stream.asset.format.video
            && self.clock.width == 0
            && self
                .ready_at
                .is_none_or(|t| t.elapsed() < Duration::from_secs(2))
    }

    pub fn snapshot(&self) -> Snapshot {
        let bytes = &self.stream.asset.bytes;
        let duration = self.clock.duration;
        let time = self.position();
        let ix = self.index();
        let frame = ix.and_then(|i| i.visible(time, duration));
        let display = match (ix, frame) {
            // Remove the small seek inset from an explicit frame step.
            // Preserve a paused clock in the middle of a long held frame.
            (Some(i), Some(n))
                if !self.ended
                    && (self.scrub.is_some()
                        || (!self.playing && (time - i.at(n)).abs() <= 0.00201)) =>
            {
                i.at(n)
            }
            _ => time,
        };
        // Give the UI actual presentation boundaries between clock ticks.
        // A nominal rate would drift across an edit or variable-rate shot.
        let upcoming = match (ix, frame) {
            (Some(i), Some(n)) if self.clock.playing && self.playing && self.target().is_none() => {
                (n + 1..i.count())
                    .take(96)
                    .map(|p| i.at(p))
                    .take_while(|&pts| pts <= time + 0.21 * f64::from(self.settings.speed))
                    .collect()
            }
            _ => Vec::new(),
        };
        Snapshot {
            revision: self.revision,
            ready: duration > 0. && !self.loading_picture(),
            time: display,
            duration,
            width: self.clock.width,
            height: self.clock.height,
            playing: self.playing && self.scrub.is_none(),
            ended: self.ended,
            waiting: self.clock.waiting
                || duration == 0.
                || self.loading_picture()
                || self.queued.is_some()
                || self.seek.is_some()
                || self.cursor.is_some(),
            seeking: self.target().is_some() || self.cursor.is_some(),
            settings: self.settings,
            frame: frame.map(|i| i + 1),
            upcoming,
            frame_count: ix.map(Index::count),
            fps: ix.and_then(Index::fps),
            can_step: self.clock.width > 0 && (ix.is_some() || self.clock.stepping),
            reads: bytes.reads.load(Ordering::Relaxed),
            hits: bytes.hits.load(Ordering::Relaxed),
            fetched: bytes.fetched.load(Ordering::Relaxed),
            buffered: self.cached.clone(),
            error: self.error.clone(),
        }
    }

    pub fn close(mut self) {
        self.previews.close();
        self.view.take();
        for (_, generator) in self.captures.drain() {
            generator.cancel();
        }
        self.decoder.stop();
        super::loader::cancel(&self.stream);
    }
}
