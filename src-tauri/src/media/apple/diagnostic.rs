//! Debug-only, muted integration check. Run on a generated media fixture
//! without starting the app, loading user state, or opening a window.
use super::super::{lookup, open, release_media, surface::Rect};
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use objc2::encode::{Encoding, RefEncode};
use objc2::{class, msg_send};
use objc2_foundation::NSString;
use objc2_foundation::{NSPoint, NSRect, NSSize};
use platform::{Object, Time};
use std::ffi::c_void;
use std::time::Instant;

enum PixelBuffer {}
unsafe impl RefEncode for PixelBuffer {
    const ENCODING_REF: Encoding = Encoding::Pointer(&Encoding::Struct("__CVBuffer", &[]));
}

#[link(name = "CoreVideo", kind = "framework")]
extern "C" {
    static kCVPixelBufferPixelFormatTypeKey: &'static NSString;
    fn CVPixelBufferLockBaseAddress(buffer: *mut PixelBuffer, flags: usize) -> i32;
    fn CVPixelBufferUnlockBaseAddress(buffer: *mut PixelBuffer, flags: usize) -> i32;
    fn CVPixelBufferGetBytesPerRow(buffer: *mut PixelBuffer) -> usize;
    fn CVPixelBufferGetWidth(buffer: *mut PixelBuffer) -> usize;
    fn CVPixelBufferGetHeight(buffer: *mut PixelBuffer) -> usize;
    fn CVPixelBufferGetBaseAddress(buffer: *mut PixelBuffer) -> *mut u8;
    fn CFRelease(ptr: *const c_void);
}

// Inspect the actual player output independently of the still-image
// generator used by capture. The synthetic fixture has 16 black/white
// blocks along the top encoding the zero-based frame number.
fn output(player: &Player) -> Object {
    unsafe {
        let pixel: Object =
            msg_send![class!(NSNumber),numberWithUnsignedInt:u32::from_be_bytes(*b"BGRA")];
        let dict: Object = msg_send![class!(NSDictionary),dictionaryWithObject:&*pixel,forKey:kCVPixelBufferPixelFormatTypeKey];
        let alloc: objc2::rc::Allocated<objc2::runtime::AnyObject> =
            msg_send![class!(AVPlayerItemVideoOutput), alloc];
        let video: Object = msg_send![alloc,initWithPixelBufferAttributes:&*dict];
        let item: Object = msg_send![&*player.decoder.player, currentItem];
        let _: () = msg_send![&*item,addOutput:&*video];
        video
    }
}

fn read_id(video: &Object, time: f64) -> Option<(u16, f64)> {
    let mut stamp = Time::ZERO;
    unsafe {
        let buf: *mut PixelBuffer = msg_send![&**video,copyPixelBufferForItemTime:Time::from_seconds(time),
            itemTimeForDisplay:&mut stamp as *mut Time];
        if buf.is_null() {
            return None;
        }
        let mut result = None;
        if CVPixelBufferLockBaseAddress(buf, 1) == 0 {
            let stride = CVPixelBufferGetBytesPerRow(buf);
            let pixels = CVPixelBufferGetBaseAddress(buf);
            if !pixels.is_null()
                && CVPixelBufferGetWidth(buf) >= 512
                && CVPixelBufferGetHeight(buf) >= 64
                && stride >= 2048
            {
                let mut n = 0u16;
                for bit in 0..16 {
                    if *pixels.add(stride * 32 + 4 * (16 + bit * 32)) > 128 {
                        n |= 1 << bit;
                    }
                }
                result = Some((n, stamp.seconds().unwrap_or(-1.)));
            }
            CVPixelBufferUnlockBaseAddress(buf, 1);
        }
        CFRelease(buf.cast());
        result
    }
}

extern "C" {
    static kCFRunLoopDefaultMode: *const c_void;
    fn CFRunLoopRunInMode(mode: *const c_void, seconds: f64, return_after: bool) -> i32;
}

fn pump(ms: u64) {
    let end = Instant::now() + Duration::from_millis(ms);
    while Instant::now() < end {
        unsafe {
            CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.005, false);
        }
    }
}

fn state(id: &str) -> Snapshot {
    PLAYERS.with(|players| players.borrow().get(id).unwrap().snapshot())
}

fn transport_checks(id: &str, d: f64) -> Result<()> {
    let act = |cmd| with_player(id, |p| p.control(cmd));
    act(Command::Settings {
        value: Settings {
            speed: 2.,
            muted: true,
            volume: 0.25,
            repeat: true,
        },
    });
    act(Command::Seek { time: d - 0.18 });
    wait(id, |s| !s.seeking)?;
    act(Command::Toggle);
    wait(id, |s| !s.seeking && s.playing && s.time < d * 0.5)?;
    act(Command::Scrub { time: 0.35 * d });
    pump(45);
    if state(id).playing {
        return Err("Playback continued while scrubbing".into());
    }
    act(Command::Seek { time: 0.33 * d });
    wait(id, |s| {
        s.playing && !s.waiting && s.time > 0.33 * d + 0.1 && s.time < d * 0.75
    })?;
    act(Command::Settings {
        value: Settings {
            speed: 1.,
            muted: true,
            ..Default::default()
        },
    });
    act(Command::Seek { time: d - 0.18 });
    wait(id, |s| !s.playing && s.ended)?;
    act(Command::Toggle);
    wait(id, |s| s.playing && !s.waiting && s.time < d * 0.5)?;
    act(Command::Pause);
    if state(id).frame_count.is_some_and(|n| n > 50) {
        act(Command::Frame { number: 31 });
        for _ in 0..15 {
            act(Command::Step { direction: 1 });
        }
        for _ in 0..9 {
            act(Command::Step { direction: -1 });
        }
        let frame = wait(id, |s| !s.seeking)?.frame;
        if frame != Some(37) {
            return Err(format!("Rapid steps landed on {frame:?}"));
        }
    }
    // Test the same sequence of commands as a timecode jump, a skip
    // inside a long exposure and a reverse skip while paused.
    if d >= 10. {
        act(Command::Timecode { time: 1.25 });
        wait(id, |s| !s.seeking)?;
        for (seconds, expected) in [(5., 6.25), (-5., 1.25)] {
            act(Command::Skip { seconds });
            let s = wait(id, |s| !s.seeking)?;
            if (s.time - expected).abs() > 0.02 {
                return Err(format!("Skip landed at {} instead of {expected}", s.time));
            }
        }
    }
    println!("transport loop, replay, seek, pause and rapid steps ok");
    Ok(())
}

fn scrub_checks(id: &str, d: f64) {
    for pass in 0..3 {
        let now = Instant::now();
        for i in 0..24 {
            let n = if pass == 1 { 23 - i } else { i };
            let time = d * 0.3 + n as f64 / 23. * (d * 0.6).min(4.);
            with_player(id, |p| p.control(Command::Scrub { time }));
            pump(16);
        }
        pump(200);
        with_player(id, |p| {
            println!(
                "drag {pass} decoded {} reused {} elapsed {} reads {} bytes {}",
                p.previews.decoded,
                p.previews.hits,
                now.elapsed().as_millis(),
                p.snapshot().reads,
                p.snapshot().fetched
            )
        });
    }
    with_player(id, |p| p.control(Command::Seek { time: d * 0.3 }));
}

fn wait(id: &str, done: impl Fn(&Snapshot) -> bool) -> Result<Snapshot> {
    let start = Instant::now();
    loop {
        pump(8);
        let s = state(id);
        if let Some(e) = s.error {
            return Err(e);
        }
        if done(&s) {
            return Ok(s);
        }
        if start.elapsed() > Duration::from_secs(30) {
            return Err(format!("Timed out {s:?}"));
        }
    }
}

fn exercise(id: &str) -> Result<()> {
    let stream = lookup(id)?;
    let mut player = Player::new(
        id.to_owned(),
        stream.clone(),
        Settings {
            muted: true,
            ..Default::default()
        },
        0.,
        Box::new(|_| {}),
    )?;
    let frame = NSRect::new(NSPoint::new(0., 0.), NSSize::new(960., 540.));
    let rect = Rect {
        x: 0.,
        y: 0.,
        width: 960.,
        height: 540.,
    };
    let (parent, owner): (platform::Object, platform::Object) = unsafe {
        let v: platform::Object = msg_send![class!(NSView), new];
        let sub: platform::Object = msg_send![class!(NSView), new];
        let _: () = msg_send![&*sub,setFrame:frame];
        let _: () = msg_send![&*v,setFrame:frame];
        let _: () = msg_send![&*v,addSubview:&*sub];
        (v, sub)
    };
    // Match the editor, where the surface starts hidden until the
    // asset is ready and the first viewport measurement has arrived.
    let view = unsafe {
        View::new(
            std::ptr::from_ref(&*owner).cast_mut().cast(),
            &player.decoder.player,
        )
    }?;
    player.view = Some(view);
    start(player)?;
    let snapshot = wait(id, |s| {
        s.duration > 0.
            && !s.waiting
            && (!stream.asset.format.video || stream.asset.index.get().is_some())
    })?;
    PLAYERS.with(|players| -> Result<()> {
        let mut players = players.borrow_mut();
        let view = players
            .get_mut(id)
            .and_then(|p| p.view.as_mut())
            .ok_or("Missing video host.")?;
        for revision in 1..=2 {
            let covers = if revision == 1 {
                vec![Rect {
                    x: 20.,
                    y: 30.,
                    width: 230.,
                    height: 110.,
                }]
            } else {
                vec![]
            };
            view.project(
                Some(Layout {
                    width: 960.,
                    height: 540.,
                    frame: rect,
                    clip: rect,
                    covers,
                }),
                revision,
            );
            view.project(None, revision - 1);
            view.check_projection(revision == 1)?;
        }
        Ok(())
    })?;
    let d = snapshot.duration;
    println!("open {}", serde_json::to_string(&snapshot).unwrap());
    if std::env::args().any(|a| a == "--scrub") {
        scrub_checks(id, d);
        wait(id, |s| !s.seeking)?;
    }
    if std::env::args().any(|a| a == "--transport") {
        transport_checks(id, d)?;
    }
    if std::env::args().any(|a| a == "--stream") {
        let before = Instant::now();
        with_player(id, |p| p.control(Command::Toggle));
        wait(id, |s| s.playing && !s.waiting && s.time > 0.05)?;
        let started = Instant::now();
        let mut stalls = 0;
        let mut waiting = false;
        while started.elapsed() < Duration::from_secs(8) {
            pump(30);
            let s = state(id);
            if let Some(e) = s.error {
                return Err(e);
            }
            if s.waiting && !waiting {
                stalls += 1;
            }
            waiting = s.waiting;
            if s.ended {
                break;
            }
        }
        with_player(id, |p| p.control(Command::Pause));
        let s = state(id);
        println!("stream startupMs {} stalls {} elapsed {:.3} position {:.3} bytes {} reads {} cacheHits {}",
            (started-before).as_millis(),stalls,started.elapsed().as_secs_f64(),s.time,s.fetched,s.reads,s.hits);
        return Ok(());
    }
    // Install the test-only output only while it has a consumer.
    let probe = std::env::args_os()
        .any(|a| a == "--pixel-id")
        .then(|| PLAYERS.with(|players| output(&players.borrow()[id])));
    for (name, cmd) in [
        ("seek", Command::Seek { time: d * 0.8 }),
        ("previous", Command::Step { direction: -1 }),
        ("next", Command::Step { direction: 1 }),
        ("begin", Command::Seek { time: 0. }),
        ("last", Command::Seek { time: d }),
    ] {
        if snapshot.width == 0 && matches!(cmd, Command::Step { .. }) {
            continue;
        }
        let now = Instant::now();
        with_player(id, |p| p.control(cmd));
        let s = wait(id, |s| !s.seeking)?;
        println!(
            "{name} {} {}",
            now.elapsed().as_millis(),
            serde_json::to_string(&s).unwrap()
        );
        if let Some(video) = &probe {
            let mut time = s.time;
            with_player(id, |p| time = p.decoder.clock().unwrap().time);
            let deadline = Instant::now() + Duration::from_secs(2);
            loop {
                if let Some((number, pts)) = read_id(video, time) {
                    println!("pixel {name} {number} {pts:.6}");
                    break;
                }
                if Instant::now() > deadline {
                    println!("pixel {name} none");
                    break;
                }
                pump(5);
            }
        }
        if s.width > 0 && std::env::args().any(|a| a == "--frames") {
            let txid = id.to_owned();
            let mut task =
                tauri::async_runtime::spawn(async move { capture(txid, 640, 360).await });
            let (tx, mut rx) = oneshot::channel();
            tauri::async_runtime::spawn(async move {
                let _ = tx.send((&mut task).await);
            });
            let now = Instant::now();
            let png = loop {
                pump(5);
                if let Ok(result) = rx.try_recv() {
                    break result.map_err(|e| e.to_string())??;
                }
                if now.elapsed() > Duration::from_secs(16) {
                    return Err("Capture timed out".into());
                }
            };
            println!("png {name} {}", STANDARD.encode(png));
        }
    }
    if let Some(video) = probe {
        with_player(id, |p| unsafe {
            let item: Object = msg_send![&*p.decoder.player, currentItem];
            let _: () = msg_send![&*item,removeOutput:&*video];
        });
    }
    for pass in 0..2 {
        for t in if pass == 0 {
            [0.25, 0.27, 0.31, 0.32]
        } else {
            [0.32, 0.31, 0.27, 0.25]
        } {
            with_player(id, |p| p.control(Command::Scrub { time: d * t }));
            pump(110);
        }
        let s = state(id);
        with_player(id, |p| {
            println!(
                "scrub {pass} reads {} previewHits {}",
                s.reads, p.previews.hits
            )
        });
    }
    with_player(id, |p| p.control(Command::Seek { time: d * 0.25 }));
    wait(id, |s| !s.seeking)?;
    with_player(id, |p| p.control(Command::Toggle));
    let play = wait(id, |s| s.playing && !s.waiting && s.time > d * 0.25 + 0.12)?;
    pump(350);
    with_player(id, |p| p.control(Command::Pause));
    let s = state(id);
    println!("pause {}", serde_json::to_string(&s).unwrap());
    if s.time <= play.time {
        return Err("Playback clock did not advance.".into());
    }
    drop((owner, parent));
    Ok(())
}

pub fn run() {
    let path = std::env::args()
        .nth(2)
        .expect("Expected an absolute media fixture path");
    let root = std::path::Path::new(&path)
        .parent()
        .unwrap()
        .to_string_lossy()
        .to_string();
    let target = std::env::args().skip_while(|a| a != "--target").nth(1);
    let result = guarded(|| -> Result<()> {
        let _: platform::Object = unsafe { msg_send![class!(NSApplication), sharedApplication] };
        let handle = tauri::async_runtime::block_on(open(root, path, target))?;
        let result = exercise(&handle.id);
        release_media(handle.id);
        pump(90);
        result
    })
    .and_then(|v| v);
    if let Err(e) = result {
        eprintln!("Media check failed: {e}");
        std::process::exit(1);
    }
}
