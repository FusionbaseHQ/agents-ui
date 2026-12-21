//! Retained scene in viewport-relative CSS coordinates. The DOM supplies a
//! front-to-back stack at rest. Gesture updates contain no terminal data.
use super::{Model, Rect};
use serde::Deserialize;
use std::collections::HashMap;

#[derive(Deserialize)]
pub(super) struct Layer {
    pub id: String,
    pub rect: Rect,
    pub parent: Option<String>,
}

#[derive(Deserialize)]
pub struct Drag {
    id: String,
    rect: Rect,
    together: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Motion {
    pan_x: f64,
    pan_y: f64,
    scale: f64,
    drag: Option<Drag>,
}
impl Default for Motion {
    fn default() -> Self {
        Self {
            pan_x: 0.,
            pan_y: 0.,
            scale: 1.,
            drag: None,
        }
    }
}

impl Rect {
    pub(super) fn bounded(self) -> bool {
        self.x.abs() <= 1e8
            && self.y.abs() <= 1e8
            && self.width > 0.
            && self.width <= 1e6
            && self.height > 0.
            && self.height <= 1e6
    }
    fn right(self) -> f64 {
        self.x + self.width
    }
    fn bottom(self) -> f64 {
        self.y + self.height
    }
    fn intersection(self, other: Self) -> Option<Self> {
        let x = self.x.max(other.x);
        let y = self.y.max(other.y);
        let w = self.right().min(other.right()) - x;
        let h = self.bottom().min(other.bottom()) - y;
        (w > 0. && h > 0.).then(|| Self::new(x, y, w, h))
    }
    fn subtract(self, cover: Self, out: &mut Vec<Self>) {
        let Some(c) = self.intersection(cover) else {
            out.push(self);
            return;
        };
        if c.y > self.y {
            out.push(Self::new(self.x, self.y, self.width, c.y - self.y))
        }
        if c.bottom() < self.bottom() {
            out.push(Self::new(
                self.x,
                c.bottom(),
                self.width,
                self.bottom() - c.bottom(),
            ))
        }
        if c.x > self.x {
            out.push(Self::new(self.x, c.y, c.x - self.x, c.height))
        }
        if c.right() < self.right() {
            out.push(Self::new(
                c.right(),
                c.y,
                self.right() - c.right(),
                c.height,
            ))
        }
    }
}

pub(super) type Projection = (Rect, Vec<Rect>);
// Resolve strings once when the window tree changes. Motion uses dense
// layer indices, including for companion traversal and occlusion tests.
pub(super) struct Stack {
    surfaces: Vec<usize>,
    children: Vec<Vec<usize>>,
    // The main thread recomputes these on every gesture. Retain all
    // storage, including each surface's scissor list, for the layout.
    frames: Vec<Rect>,
    moved: Vec<bool>,
    pending: Vec<usize>,
    scratch: Vec<Rect>,
    pub projections: Vec<Projection>,
}
impl Stack {
    pub fn new(model: &Model) -> Self {
        let ids: HashMap<_, _> = model
            .layers
            .iter()
            .enumerate()
            .map(|(i, l)| (l.id.as_str(), i))
            .collect();
        let mut children = vec![vec![]; ids.len()];
        for (i, l) in model.layers.iter().enumerate() {
            if let Some(&j) = l.parent.as_deref().and_then(|p| ids.get(p)) {
                children[j].push(i);
            }
        }
        let surfaces = model
            .surfaces
            .iter()
            .map(|s| ids.get(s.item.as_str()).copied().unwrap_or(0))
            .collect();
        Self {
            surfaces,
            children,
            frames: model.layers.iter().map(|l| l.rect).collect(),
            moved: vec![false; model.layers.len()],
            pending: Vec::new(),
            scratch: Vec::new(),
            projections: model
                .surfaces
                .iter()
                .map(|s| (s.rect, Vec::new()))
                .collect(),
        }
    }
}
impl Motion {
    #[cfg(debug_assertions)]
    pub(super) fn cluster(id: &str, rect: Rect) -> Self {
        Self {
            drag: Some(Drag {
                id: id.into(),
                rect,
                together: true,
            }),
            ..Self::default()
        }
    }

    pub fn valid(&self) -> bool {
        self.pan_x.abs() <= 1e8
            && self.pan_y.abs() <= 1e8
            && (0.001..=1000.).contains(&self.scale)
            && self.drag.as_ref().is_none_or(|d| d.rect.bounded())
    }
    fn transform(&self, rect: Rect) -> Rect {
        Rect::new(
            rect.x * self.scale + self.pan_x,
            rect.y * self.scale + self.pan_y,
            rect.width * self.scale,
            rect.height * self.scale,
        )
    }
    /// Recompute in place and report changes to the set of visible surfaces.
    pub(super) fn project(&self, model: &Model, stack: &mut Stack) -> bool {
        let Stack {
            surfaces,
            children,
            frames,
            moved,
            pending,
            scratch,
            projections,
        } = stack;
        moved.fill(false);
        let mut delta = (0., 0.);
        let mut top = None;
        for (frame, layer) in frames.iter_mut().zip(&model.layers) {
            *frame = self.transform(layer.rect);
        }
        if let Some(d) = &self.drag {
            if let Some(i) = model.layers.iter().position(|l| l.id == d.id) {
                top = Some(i);
                let next = self.transform(d.rect);
                delta = (next.x - frames[i].x, next.y - frames[i].y);
                frames[i] = next;
                moved[i] = true;
                if d.together {
                    pending.push(i);
                    while let Some(p) = pending.pop() {
                        for &j in &children[p] {
                            if !moved[j] {
                                moved[j] = true;
                                frames[j].x += delta.0;
                                frames[j].y += delta.1;
                                pending.push(j);
                            }
                        }
                    }
                }
            }
        }
        let viewport = Rect::new(0., 0., model.viewport.width, model.viewport.height);
        let mut changed = false;
        for ((s, &index), (rect, clips)) in
            model.surfaces.iter().zip(surfaces.iter()).zip(projections)
        {
            let was_hidden = clips.is_empty();
            clips.clear();
            let mut r = self.transform(s.rect);
            let frame = frames.get(index).copied().unwrap_or(viewport);
            if moved.get(index) == Some(&true) {
                r.x += delta.0;
                r.y += delta.1;
                if top == Some(index) {
                    r.width = (r.width + frame.width - model.layers[index].rect.width * self.scale)
                        .max(1.);
                    r.height = (r.height + frame.height
                        - model.layers[index].rect.height * self.scale)
                        .max(1.);
                }
            }
            if let Some(clip) = r.intersection(viewport).and_then(|c| c.intersection(frame)) {
                clips.push(clip);
                let end = if top == Some(index) { 0 } else { index };
                let raised = top.filter(|&i| i > index);
                for i in (0..end).chain(raised) {
                    let b = frames[i];
                    let cover = Rect::new(b.x - 4., b.y - 4., b.width + 8., b.height + 8.);
                    if cover.x >= clip.right()
                        || cover.y >= clip.bottom()
                        || cover.right() <= clip.x
                        || cover.bottom() <= clip.y
                    {
                        continue;
                    }
                    scratch.clear();
                    for part in clips.drain(..) {
                        part.subtract(cover, scratch);
                    }
                    std::mem::swap(clips, scratch);
                    // Bound command count even for pathological stacks. Leave
                    // the backing web surface visible on excess fragmentation.
                    if clips.len() > 64 {
                        clips.clear();
                    }
                    if clips.is_empty() {
                        break;
                    }
                }
            }
            *rect = r;
            changed |= was_hidden != clips.is_empty();
        }
        changed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn cover_and_move_linked_windows() {
        let model: Model = serde_json::from_value(json!({
            "width":500,"height":400,"viewport":{"x":0,"y":0,"width":500,"height":400},
            "live":["s"],"remotes":[],
            "layers":[{"id":"a","rect":{"x":20,"y":20,"width":200,"height":200}},
                      {"id":"b","parent":"a","rect":{"x":0,"y":0,"width":240,"height":240}}],
            "surfaces":[{"item":"b","kind":"terminal","session":"s","cols":90,"rows":25,"fg":0,"bg":0,
                         "rect":{"x":0,"y":0,"width":240,"height":240}}]
        })).unwrap();
        assert!(model.valid());
        let mut m = Motion::default();
        let mut stack = Stack::new(&model);
        assert!(m.project(&model, &mut stack));
        assert!(!m.project(&model, &mut stack));
        let clips = &stack.projections[0].1;
        assert_eq!(clips.len(), 4);
        assert_eq!(
            clips.iter().map(|c| c.width * c.height).sum::<f64>(),
            240. * 240. - 208. * 208.
        );
        m.drag = Some(Drag {
            id: "a".into(),
            rect: Rect::new(60., 90., 200., 200.),
            together: true,
        });
        assert!(!m.project(&model, &mut stack));
        let r = stack.projections[0].0;
        assert_eq!((r.x, r.y), (40., 70.));
        m.drag.as_mut().unwrap().together = false;
        assert!(!m.project(&model, &mut stack));
        assert_eq!(stack.projections[0].0.x, 0.);
        m.scale = 2.;
        m.pan_x = -480.;
        assert!(m.project(&model, &mut stack));
        assert!(stack.projections[0].1.is_empty());
        assert!(!m.project(&model, &mut stack));
        assert!(Motion::default().project(&model, &mut stack));
        assert_eq!(stack.projections[0].1.len(), 4);
        m.scale = f64::NAN;
        assert!(!m.valid());
    }
}
