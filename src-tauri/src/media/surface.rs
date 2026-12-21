//! Clip the native picture to the visible portion of the editor. Cutting
//! holes in the picture (rather than scaling each piece) preserves aspect,
//! screen position and z order while panning and dragging other windows.
use serde::Deserialize;

#[derive(Clone, Copy, Deserialize, Debug, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    fn valid(self) -> bool {
        self.x.abs() <= 1e7
            && self.y.abs() <= 1e7
            && (0.0..=1e6).contains(&self.width)
            && (0.0..=1e6).contains(&self.height)
    }
    fn right(self) -> f64 {
        self.x + self.width
    }
    fn bottom(self) -> f64 {
        self.y + self.height
    }

    fn intersect(self, other: Self) -> Option<Self> {
        let x = self.x.max(other.x);
        let y = self.y.max(other.y);
        let width = self.right().min(other.right()) - x;
        let height = self.bottom().min(other.bottom()) - y;
        (width > 0. && height > 0.).then_some(Self {
            x,
            y,
            width,
            height,
        })
    }

    fn cut(self, by: Self, out: &mut Vec<Self>) {
        let Some(c) = self.intersect(by) else {
            out.push(self);
            return;
        };
        if c.y > self.y {
            out.push(Self {
                height: c.y - self.y,
                ..self
            });
        }
        if c.bottom() < self.bottom() {
            out.push(Self {
                y: c.bottom(),
                height: self.bottom() - c.bottom(),
                ..self
            });
        }
        if c.x > self.x {
            out.push(Self {
                x: self.x,
                width: c.x - self.x,
                ..c
            });
        }
        if c.right() < self.right() {
            out.push(Self {
                x: c.right(),
                width: self.right() - c.right(),
                ..c
            });
        }
    }
}

#[derive(Deserialize, Debug)]
pub struct Layout {
    pub width: f64,
    pub height: f64,
    pub frame: Rect,
    pub clip: Rect,
    pub covers: Vec<Rect>,
}

impl Layout {
    pub fn valid(&self) -> bool {
        (1.0..=100_000.).contains(&self.width)
            && (1.0..=100_000.).contains(&self.height)
            && self.frame.valid()
            && self.clip.valid()
            && self.covers.len() <= 256
            && self.covers.iter().all(|r| r.valid())
    }

    pub fn visible(&self) -> Vec<Rect> {
        let screen = Rect {
            x: 0.,
            y: 0.,
            width: self.width,
            height: self.height,
        };
        let Some(rect) = self
            .clip
            .intersect(screen)
            .and_then(|r| r.intersect(self.frame))
        else {
            return vec![];
        };
        let mut parts = vec![rect];
        let mut next = Vec::new();
        for cover in &self.covers {
            for part in parts.drain(..) {
                part.cut(*cover, &mut next);
                if next.len() > 1024 {
                    return vec![];
                }
            }
            std::mem::swap(&mut parts, &mut next);
        }
        parts
    }
}
