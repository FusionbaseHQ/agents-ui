//! Offscreen rendering diagnostic. No window and no project data.
use super::*;
use std::cell::Cell;
extern "C" {
    fn ac_benchmark(shader: *const c_char);
}
thread_local! {
    static STEP:Cell<Option<u32>>=const{Cell::new(None)};
    static PATCH:RefCell<Vec<u8>>=const{RefCell::new(Vec::new())};
}

pub fn run() {
    let dense = std::env::args_os().any(|a| a == "--dense");
    let (cols, rows) = if dense { (180, 64) } else { (88, 26) };
    let surfaces: Vec<_> = (0..18)
        .map(|i| {
            let rect = Rect::new(
                80. + (i % 4) as f64 * 375.,
                35. + (i / 4) as f64 * 203.,
                350.,
                170.,
            );
            if i < 16 {
                Surface {
                    item: format!("item{i}"),
                    rect,
                    session: format!("pty{i}"),
                    content: Content::Terminal {
                        cols,
                        rows,
                        fg: 0xe2dfd7,
                        bg: 0x0d0f12,
                    },
                }
            } else {
                Surface {
                    item: format!("item{i}"),
                    rect,
                    session: "remote".into(),
                    content: Content::Display {
                        source: Rect::new(if i == 16 { 0. } else { 3840. }, 0., 3840., 2160.),
                    },
                }
            }
        })
        .collect();
    let model = Model {
        width: 1600.,
        height: 1050.,
        viewport: Rect::new(0., 0., 1600., 1050.),
        layers: surfaces
            .iter()
            .enumerate()
            .map(|(i, s)| Layer {
                id: s.item.clone(),
                rect: s.rect,
                parent: (1..6).contains(&i).then(|| "item0".to_string()),
            })
            .collect(),
        surfaces,
        live: HashSet::new(),
        remotes: HashSet::new(),
    };
    ACTIVE.with(|c| {
        *c.borrow_mut() = Some(Canvas::new(model, terminal::Runtime::fixture(cols, rows)))
    });
    STEP.set(Some(0));
    if std::env::args_os().any(|a| a == "--streaming") {
        PATCH.with(|p| *p.borrow_mut() = vec![0; 512 * 256 * 4]);
    }
    unsafe { ac_benchmark(SHADER.as_ptr()) }
}
pub(super) fn animate(canvas: &mut Canvas) {
    let Some(i) = STEP.get() else { return };
    if i == 0 {
        canvas.textures.insert("remote".into(), 1);
        let block = [35, 64, 102, 255].repeat(7680 * 120);
        for y in (0..2160).step_by(120) {
            let upload = Upload::stage([0, y, 7680, 120], &block, 7680 * 4).unwrap();
            assert!(Upload::submit(1, 7680, 2160, &[upload], |_| {}));
        }
    }
    PATCH.with(|p| {
        let mut bytes = p.borrow_mut();
        if !bytes.is_empty() {
            canvas.runtime.animate_fixture(i);
            bytes.fill((i % 192) as u8);
            let upload = Upload::stage([3584, 960, 512, 256], &bytes, 512 * 4).unwrap();
            assert!(Upload::submit(1, 7680, 2160, &[upload], |_| {}));
        }
    });
    let mut rect = canvas.model.layers[0].rect;
    rect.x += (i as f64 / 31.).sin() * 14.;
    canvas.project(Motion::cluster("item0", rect), false);
    STEP.set(Some(i + 1));
}
