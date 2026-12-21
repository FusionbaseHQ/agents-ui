//! Integration and unit tests for the media streaming path.
use super::*;
use std::fs;
use std::path::PathBuf;
use tauri::async_runtime::block_on;

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "agents-media-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(fs::canonicalize(path).unwrap())
    }
    fn file(&self, name: &str) -> String {
        self.0.join(name).to_str().unwrap().into()
    }
    async fn open(&self, name: &str) -> Result<OpenMedia> {
        open(self.0.to_str().unwrap().into(), self.file(name), None).await
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn sparse_range_beyond_four_gib_shared_until_version_changes() {
    use std::io::{Seek, SeekFrom, Write};
    let d = Fixture::new();
    let name = "movie #1.MOV";
    let at = (1_u64 << 32) + PAGE - 3;
    let mut f = fs::File::create(d.file(name)).unwrap();
    f.seek(SeekFrom::Start(at)).unwrap();
    f.write_all(b"picture").unwrap();
    block_on(async {
        let handle = d.open(name).await.unwrap();
        assert_eq!(handle.size, at + 7);
        let a = lookup(&handle.id).unwrap();
        assert_eq!(a.read(at, 7).await.unwrap(), b"picture");
        assert_eq!(a.asset.bytes.fetched.load(Ordering::Relaxed), PAGE * 2 + 4);
        assert!(a.read(at + 7, 1).await.is_err());
        assert!(a.read(u64::MAX, 2).await.is_err());
        let next = d.open(name).await.unwrap();
        let b = lookup(&next.id).unwrap();
        assert!(Arc::ptr_eq(&a.asset, &b.asset));
        release_media(handle.id.clone());
        assert!(lookup(&handle.id).is_err());
        assert!(a.read(at, 1).await.is_err());
        assert_eq!(b.read(at + 2, 5).await.unwrap(), b"cture");
        f.write_all(b"x").unwrap();
        assert_eq!(b.read(PAGE * 100, 10).await.unwrap_err(), source::CHANGED);
        assert!(b.read(at, 7).await.is_err());
        let replacement = d.open(name).await.unwrap();
        let c = lookup(&replacement.id).unwrap();
        assert!(!Arc::ptr_eq(&b.asset, &c.asset));
        assert_eq!(c.read(at, 8).await.unwrap(), b"picturex");
        release_media(next.id);
        release_media(replacement.id);
    });
}

#[test]
fn invalid_local_or_remote_items_do_not_get_a_capability() {
    let d = Fixture::new();
    let other = Fixture::new();
    fs::write(d.file("zero.mp3"), []).unwrap();
    fs::write(d.file("a.txt"), b"text").unwrap();
    fs::write(other.file("clip.mp4"), b"clip").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(other.file("clip.mp4"), d.file("link.mp4")).unwrap();
    block_on(async {
        for name in ["zero.mp3", "missing.wav", "link.mp4", "a.txt"] {
            assert!(d.open(name).await.is_err());
        }
        assert!(open(d.file(""), other.file("clip.mp4"), None)
            .await
            .is_err());
        for path in ["/project2/a.mp4", "/project/../a.mp4", "/project"] {
            assert!(Location::new("/project".into(), path.into(), Some("box".into())).is_err());
        }
    });
}

#[cfg(target_family = "unix")]
pub(crate) fn remote_assets(target: &str, home: &str) {
    // All files live inside the disposable SSH test container. The seek
    // target lies past 4 GiB so a sequential download would fail this test.
    let run = |script: &str| {
        let result = crate::ssh_fs::run_ssh_mutation_script(
            target,
            script,
            &[home.into()],
            "media test fixtures",
        )
        .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    };
    run(r#"set -e
mkdir -p "$1/media"
cd "$1/media"
printf first > "N° 1.mp4"
printf last | dd of="N° 1.mp4" bs=1 seek=4294967299 conv=notrunc 2>/dev/null
ln -s "N° 1.mp4" link.mp4
ln -s "$1" escape
printf outside > "$1/outside.mp4"
"#);
    let root = format!("{home}/media");
    let open = |file: &str| open(root.clone(), format!("{root}/{file}"), Some(target.into()));
    block_on(async {
        let one = open("N° 1.mp4").await.unwrap();
        assert_eq!(one.size, 4294967303);
        let stream = lookup(&one.id).unwrap();
        let cache = &stream.asset.bytes;
        assert_eq!(cache.fetched.load(Ordering::Relaxed), PAGE);
        assert_eq!(stream.read(0, 5).await.unwrap(), b"first");
        assert_eq!(stream.read(one.size - 4, 4).await.unwrap(), b"last");
        let p = PAGE * 19027;
        let marker = stream.read(p + 120, 2 * PAGE as usize + 512).await.unwrap();
        assert!(marker.iter().all(|b| *b == 0));
        let reads = cache.reads.load(Ordering::Relaxed);
        assert_eq!(reads, 3);
        for at in [0, p, p + PAGE, p + PAGE * 2, p + PAGE, p, 0] {
            assert_eq!(stream.read(at, 8192).await.unwrap().len(), 8192);
        }
        assert_eq!(cache.reads.load(Ordering::Relaxed), reads);
        assert!(cache.fetched.load(Ordering::Relaxed) < PAGE * 5);
        let peer = open("N° 1.mp4").await.unwrap();
        assert!(Arc::ptr_eq(&lookup(&peer.id).unwrap().asset, &stream.asset));
        assert_eq!(cache.reads.load(Ordering::Relaxed), reads);
        assert!(open("link.mp4").await.is_err());
        assert!(open("escape/outside.mp4").await.is_err());
        run(r#"printf changed > "$1/media/N° 1.mp4""#);
        assert_eq!(stream.read(PAGE * 7, 4).await.unwrap_err(), source::CHANGED);
        assert!(stream.read(0, 5).await.is_err());
        let new = open("N° 1.mp4").await.unwrap();
        assert_eq!(
            lookup(&new.id).unwrap().read(0, 7).await.unwrap(),
            b"changed"
        );
        for id in [one.id, peer.id, new.id] {
            release_media(id);
        }
    });
}

fn atom(name: &[u8; 4], data: &[u8]) -> Vec<u8> {
    [
        ((data.len() + 8) as u32).to_be_bytes().as_slice(),
        name,
        data,
    ]
    .concat()
}
fn words(v: &[u32]) -> Vec<u8> {
    v.iter().flat_map(|x| x.to_be_bytes()).collect()
}

#[test]
fn preview_ranges_include_b_frame_dependencies_and_sync_samples_in_one_chunk() {
    use std::io::{Seek, SeekFrom, Write};
    let d = Fixture::new();
    let mut file = fs::File::create(d.file("packed.mov")).unwrap();
    let size = PAGE as u32;
    let scale = words(&[0, 0, 0, 1000]);
    let track = atom(
        b"trak",
        &atom(
            b"mdia",
            &[
                atom(b"mdhd", &scale),
                atom(b"hdlr", &[&[0; 8][..], b"vide"].concat()),
                atom(
                    b"minf",
                    &atom(
                        b"stbl",
                        &[
                            atom(b"stts", &words(&[0, 1, 4, 40])),
                            atom(
                                b"ctts",
                                &words(&[0x01000000, 4, 1, 0, 1, 40, 1, (-40_i32) as u32, 1, 0]),
                            ),
                            atom(b"stss", &words(&[0, 2, 1, 4])),
                            atom(b"stsc", &words(&[0, 1, 1, 4, 1])),
                            atom(b"stco", &words(&[0, 1, 256])),
                            atom(
                                b"stsz",
                                &words(&[0, 0, 4, size, size - 50, size + 50, size]),
                            ),
                        ]
                        .concat(),
                    ),
                ),
            ]
            .concat(),
        ),
    );
    file.write_all(&words(&[5 * size])).unwrap();
    file.write_all(b"mdat").unwrap();
    file.seek(SeekFrom::Start(PAGE * 5)).unwrap();
    file.write_all(&atom(b"moov", &[atom(b"mvhd", &scale), track].concat()))
        .unwrap();
    block_on(async {
        let handle = d.open("packed.mov").await.unwrap();
        let stream = lookup(&handle.id).unwrap();
        let ix = Index::load(&stream).await.unwrap();
        assert_eq!(ix.sync_offset(0.12), Some(PAGE * 3 + 256));
        assert_eq!(ix.preview_pages(0., 0.), Some((0, 2, 2)));
        assert_eq!(ix.preview_pages(0.04, -0.04), Some((0, 4, 4)));
        assert_eq!(ix.preview_pages(0.04, 0.04), Some((0, 4, 5)));
        assert_eq!(ix.preview_pages(0.08, 23.), Some((0, 4, 4)));
        assert_eq!(ix.preview_pages(0.12, -0.04), Some((3, 5, 5)));
        release_media(handle.id);
        assert!(Index::load(&stream).await.is_none());
    });
}

#[test]
fn late_moov_with_b_frames_edits_variable_rate_and_64_bit_chunks() {
    use std::io::{Seek, SeekFrom, Write};
    use transport::Target;
    let d = Fixture::new();
    let mut file = fs::File::create(d.file("late.mp4")).unwrap();
    let length = 1u64 << 33;
    file.write_all(&atom(b"ftyp", b"isom")).unwrap();
    file.write_all(&[0, 0, 0, 1, b'm', b'd', b'a', b't'])
        .unwrap();
    file.write_all(&length.to_be_bytes()).unwrap();
    file.seek(SeekFrom::Start(length + 12)).unwrap();
    let hz = words(&[0, 0, 0, 1000]);
    let track = atom(
        b"trak",
        &[
            atom(b"edts", &atom(b"elst", &words(&[0, 1, 190, 20, 65536]))),
            atom(
                b"mdia",
                &[
                    atom(b"mdhd", &hz),
                    atom(b"hdlr", &[&[0; 8][..], b"vide"].concat()),
                    atom(
                        b"minf",
                        &atom(
                            b"stbl",
                            &[
                                atom(b"stts", &words(&[0, 2, 3, 40, 1, 70])),
                                // DTS 0,40,80,120. PTS 20,100,60,140. First edit starts at 20.
                                atom(
                                    b"ctts",
                                    &words(&[
                                        0x01000000,
                                        4,
                                        1,
                                        20,
                                        1,
                                        60,
                                        1,
                                        (-20i32) as u32,
                                        1,
                                        20,
                                    ]),
                                ),
                                atom(b"stss", &words(&[0, 2, 1, 4])),
                                atom(b"stsc", &words(&[0, 1, 1, 1, 1])),
                                atom(b"co64", &words(&[0, 4, 0, 60, 0, 400, 0, 800, 1, 90])),
                            ]
                            .concat(),
                        ),
                    ),
                ]
                .concat(),
            ),
        ]
        .concat(),
    );
    file.write_all(&atom(b"moov", &[atom(b"mvhd", &hz), track].concat()))
        .unwrap();
    block_on(async {
        let handle = d.open("late.mp4").await.unwrap();
        let stream = lookup(&handle.id).unwrap();
        let asset = &stream.asset;
        let ix = Index::load(&stream).await.unwrap();
        assert_eq!(ix.count(), 4);
        assert!(ix.fps().is_none());
        assert_eq!(ix.at(0), 0.);
        assert_eq!(ix.at(1), 0.04);
        assert_eq!(ix.at(2), 0.08);
        assert_eq!(ix.at(3), 0.12);
        assert_eq!(ix.at(4), 0.19);
        assert_eq!(ix.sync_offset(0.110), Some(60));
        assert_eq!(ix.sync_offset(0.135), Some((1 << 32) + 90));
        assert_eq!(Target::at(0.091, 0.19, Some(&ix)).time, 0.08);
        assert_eq!(Target::step(-1, 0.14, 0.19, &ix).time, 0.08);
        assert_eq!(Target::step(1, 0.19, 0.19, &ix).time, 0.12);
        assert_eq!(Target::step(-1, 0., 0.19, &ix).time, 0.);
        assert!(asset.bytes.fetched.load(Ordering::Relaxed) < PAGE * 2);
        release_media(handle.id);
    });
}

#[test]
fn timecode_round_trips_frames_but_timeline_keeps_the_clock_within_a_hold() {
    use transport::Target;
    for hz in [24., 30., 60., 120.] {
        let dt = 1.001 / hz;
        let duration = 600. * dt;
        let ix = Index::new((0..600).map(|i| i as f64 * dt).collect(), duration, vec![]).unwrap();
        for i in 0..600 {
            let displayed = (ix.at(i) * 1000.).round() / 1000.;
            let typed = Target::timeline(displayed, duration, Some(&ix), true);
            assert_eq!(ix.frame(typed.seek), i);
            let pointer = Target::timeline(displayed, duration, Some(&ix), false);
            assert_eq!(ix.frame(pointer.seek), ix.frame(displayed));
        }
        let last = Target::timeline(duration, duration, Some(&ix), false);
        assert!(last.seek < duration && ix.frame(last.seek) == 599);
    }
    let ix = Index::new(vec![0., 10., 15., 17., 18., 19.], 20., vec![]).unwrap();
    for time in [5., 7.123, 14., 18.5] {
        let p = Target::timeline(time, 20., Some(&ix), false);
        assert_eq!((p.time, p.seek), (time, time));
    }
    assert_eq!(Target::at(5., 20., Some(&ix)).time, 0.);
    assert_eq!(Target::step(1, 5., 20., &ix).time, 10.);
    assert_eq!(Target::step(-1, 14., 20., &ix).time, 0.);
}

#[test]
fn snapping_preserves_fractional_fps_first_last_and_audio_tails() {
    use transport::Target;
    let dt = 1001. / 30000.;
    let ix = Index::new((0..600).map(|i| i as f64 * dt).collect(), 600. * dt, vec![]).unwrap();
    assert!((ix.fps().unwrap() - 30000. / 1001.).abs() < 1e-8);
    for i in 0..600 {
        let p = Target::frame(i, 600. * dt, &ix);
        assert_eq!(ix.frame(p.seek), i);
        assert_eq!(ix.frame((p.time * 1e6).round() / 1e6), i);
    }
    assert_eq!(Target::at(600. * dt, 600. * dt, Some(&ix)).time, 599. * dt);
    assert_eq!(Target::at(21., 23., Some(&ix)).time, 21.);
    assert_eq!(Target::at(-1., 23., None).time, 0.);
    assert_eq!(Target::at(1.75, 23., None).time, 1.75);
    assert_eq!(Target::at(24., 23., None).time, 23.);
}

#[test]
fn do_not_predict_unordered_edits_or_show_half_cached_gops() {
    let offsets = vec![(0., PAGE), (1., PAGE * 2), (2., PAGE * 7), (3., PAGE * 12)];
    let ix = Index::new(vec![0., 1., 2., 3.], 4., offsets).unwrap();
    assert_eq!(ix.horizon(0., 1.), 7);
    assert_eq!(ix.horizon(1., 1.), 12);
    assert_eq!(ix.horizon(3., 1.), 0);
    assert_eq!(
        ix.buffered(&[[0, PAGE * 7], [PAGE * 12, PAGE * 16]], PAGE * 16),
        vec![[0., 2.], [3., 4.]]
    );
    assert!(ix.buffered(&[[0, PAGE * 2 - 1]], PAGE * 16).is_empty());
    let ix = Index::new(
        vec![0., 1., 2.],
        3.,
        vec![(0., PAGE), (1., 0), (2., PAGE * 7)],
    )
    .unwrap();
    assert_eq!(ix.horizon(0., 1.), 0);
}

#[test]
fn overlapping_windows_clip_the_picture_without_changing_original_rect() {
    use surface::{Layout, Rect};
    let frame = Rect {
        x: -30.,
        y: 10.,
        width: 100.,
        height: 100.,
    };
    let mut layout = Layout {
        frame,
        width: 120.,
        height: 90.,
        clip: Rect {
            x: 0.,
            y: 0.,
            width: 100.,
            height: 100.,
        },
        covers: vec![
            Rect {
                x: 10.,
                y: 30.,
                width: 40.,
                height: 30.,
            },
            Rect {
                x: 20.,
                y: 40.,
                width: 20.,
                height: 40.,
            },
        ],
    };
    let pieces = layout.visible();
    assert_eq!(layout.frame, frame);
    assert_eq!(
        pieces.iter().map(|r| r.width * r.height).sum::<f64>(),
        70. * 80. - 1200. - 400.
    );
    assert!(pieces
        .iter()
        .all(|r| r.x >= 0. && r.y >= 10. && r.x + r.width <= 70. && r.y + r.height <= 90.));
    layout.covers.push(layout.clip);
    assert!(layout.visible().is_empty());
    layout.frame.y = f64::NAN;
    assert!(!layout.valid());
}

#[test]
fn audio_sample_counts_use_streaminfo_or_the_last_matching_ogg_page() {
    fn page(flags: u8, id: u32, position: u64, payload: &[u8]) -> Vec<u8> {
        let mut b = vec![0; 28];
        b[0..4].copy_from_slice(b"OggS");
        b[5] = flags;
        b[6..14].copy_from_slice(&position.to_le_bytes());
        b[14..18].copy_from_slice(&id.to_le_bytes());
        b[26] = 1;
        b[27] = payload.len() as u8;
        b.extend_from_slice(payload);
        b
    }
    let d = Fixture::new();
    let mut flac = vec![0u8; 42];
    flac[..8].copy_from_slice(b"fLaC\x80\0\0\x22");
    let samples = (1u64 << 33) + 12345;
    let data = (48000u64 << 44) | (1 << 41) | samples;
    flac[18..26].copy_from_slice(&data.to_be_bytes());
    fs::write(d.file("long.flac"), flac).unwrap();
    let mut opus = page(2, 7, 0, b"OpusHead\x01\x02\x38\x01\x80\xbb\0\0\0\0\0");
    opus.resize(1024 * 1024, 0);
    for stream in [7, 8] {
        let end = page(4, stream, 48000 * 70 + 312, b"last");
        fs::write(
            d.file(&format!("song{stream}.opus")),
            [&*opus, &*end].concat(),
        )
        .unwrap();
    }
    block_on(async {
        let f = d.open("long.flac").await.unwrap();
        assert_eq!(f.tags.channels, Some(2));
        assert_eq!(
            lookup(&f.id).unwrap().audio_duration,
            Some(samples as f64 / 48000.)
        );
        release_media(f.id);
        for (name, expected) in [("song7.opus", Some(70.)), ("song8.opus", None)] {
            let f = d.open(name).await.unwrap();
            let s = lookup(&f.id).unwrap();
            assert_eq!(s.audio_duration, expected);
            assert_eq!(f.tags.sample_rate, Some(48000));
            assert!(s.asset.bytes.fetched.load(Ordering::Relaxed) <= AUDIO_HEADER + 2 * PAGE);
            assert_eq!(s.asset.bytes.reads.load(Ordering::Relaxed), 2);
            release_media(f.id);
        }
    });
}
