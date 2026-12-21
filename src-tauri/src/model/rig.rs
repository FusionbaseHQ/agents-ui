use super::bounds::{Bounds, Envelope};
use super::math::{multiply, normalize, slerp, Mat4, Transform};
use super::Result;
use serde::Serialize;

#[derive(Default)]
pub(super) struct Node {
    pub name: String,
    pub parent: Option<usize>,
    pub matrix: Option<Mat4>,
    pub transform: Transform,
    pub weights: Vec<f32>,
}

#[derive(Default)]
pub(super) struct Skin {
    pub joints: Vec<usize>,
    pub inverse_bind: Vec<Mat4>,
    pub offset: usize,
}

#[derive(Serialize)]
pub(super) struct Joint {
    node: usize,
    name: String,
    parent: Option<usize>,
    depth: usize,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Path {
    Translation,
    Rotation,
    Scale,
    Weights,
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Interpolation {
    Step,
    Linear,
    Cubic,
}

pub(super) struct Channel {
    pub node: usize,
    pub path: Path,
    pub interpolation: Interpolation,
    pub times: Vec<f32>,
    pub values: Vec<f32>,
}

#[derive(Serialize)]
pub(super) struct Clip {
    pub name: String,
    pub duration: f32,
    #[serde(skip)]
    pub channels: Vec<Channel>,
}

#[derive(Default)]
pub(super) struct Rig {
    pub nodes: Vec<Node>,
    pub skins: Vec<Skin>,
    pub clips: Vec<Clip>,
    pub weight_offsets: Vec<usize>,
    pub envelopes: Vec<Envelope>,
    order: Vec<usize>,
    matrix_count: usize,
}

pub(super) struct Pose {
    pub matrices: Vec<Mat4>,
    pub weights: Vec<f32>,
    pub bounds: Option<Bounds>,
}

impl Pose {
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(self.matrices.len() * 64 + self.weights.len() * 4 + 24);
        for f in self.matrices.iter().flatten().chain(&self.weights) {
            bytes.extend_from_slice(&f.to_le_bytes());
        }
        if let Some(bounds) = self.bounds {
            for f in bounds.packed() {
                bytes.extend_from_slice(&f.to_le_bytes());
            }
        }
        bytes
    }
}

impl Channel {
    fn sample(&self, time: f32, out: &mut [f32]) {
        let width = out.len();
        let stride = width
            * if self.interpolation == Interpolation::Cubic {
                3
            } else {
                1
            };
        let bias = if stride != width { width } else { 0 };
        let end = self.times.partition_point(|t| *t <= time);
        let start = end.saturating_sub(1);
        let a = start * stride + bias;
        let v = &self.values[a..a + width];
        if end == 0 || end == self.times.len() || self.interpolation == Interpolation::Step {
            out.copy_from_slice(v);
            return;
        }

        let dt = self.times[end] - self.times[start];
        let t = (time - self.times[start]) / dt;
        let b = end * stride + bias;
        let w = &self.values[b..b + width];
        if self.interpolation == Interpolation::Cubic {
            // glTF Hermite tangents are derivatives with respect to seconds.
            let t2 = t * t;
            let t3 = t2 * t;
            for k in 0..width {
                out[k] = (2. * t3 - 3. * t2 + 1.) * v[k]
                    + (t3 - 2. * t2 + t) * dt * self.values[a + width + k]
                    + (3. * t2 - 2. * t3) * w[k]
                    + (t3 - t2) * dt * self.values[b - width + k];
            }
            if self.path == Path::Rotation {
                let q = normalize([out[0], out[1], out[2], out[3]], [0., 0., 0., 1.]);
                out.copy_from_slice(&q);
            }
        } else if self.path == Path::Rotation {
            out.copy_from_slice(&slerp(v, w, t));
        } else {
            for k in 0..width {
                out[k] = v[k] * (1. - t) + w[k] * t;
            }
        }
    }
}

impl Rig {
    pub fn prepare(&mut self) -> Result<Vec<Joint>> {
        let n = self.nodes.len();
        if n == 0 || n > 16_384 {
            return Err("Model must contain 1–16384 nodes.".into());
        }
        let mut children = vec![vec![]; n];
        let mut offsets = vec![0];
        let mut order = Vec::with_capacity(n);
        let mut weights = 0;
        for (i, node) in self.nodes.iter().enumerate() {
            if let Some(parent) = node.parent {
                children
                    .get_mut(parent)
                    .ok_or("Unknown parent node.")?
                    .push(i);
            } else {
                order.push(i);
            }
            weights += node.weights.len();
            offsets.push(weights);
        }
        if weights > 262_144 {
            return Err("Too many instance morph weights.".into());
        }
        let mut count = n;
        let mut is_joint = vec![false; n];
        for skin in &mut self.skins {
            if skin.joints.len() != skin.inverse_bind.len() {
                return Err("Invalid inverse bind matrices.".into());
            }
            skin.offset = count;
            count += skin.joints.len();
            if count > 32768 {
                return Err("Skin palette is too large.".into());
            }
            for &j in &skin.joints {
                *is_joint.get_mut(j).ok_or("Unknown joint node.")? = true;
            }
        }
        // Traverse iteratively so a deep hierarchy cannot overflow the stack.
        let mut joints = vec![];
        let mut ancestors = vec![None; n];
        let mut depths = vec![0; n];
        let mut stack: Vec<_> = order.drain(..).rev().collect();
        while let Some(i) = stack.pop() {
            order.push(i);
            let mut parent = ancestors[i];
            let mut depth = depths[i];
            if is_joint[i] {
                joints.push(Joint {
                    node: i,
                    name: self.nodes[i].name.clone(),
                    parent,
                    depth,
                });
                parent = Some(i);
                depth += 1;
            }
            for &child in children[i].iter().rev() {
                ancestors[child] = parent;
                depths[child] = depth;
                stack.push(child);
            }
        }
        if order.len() != n {
            return Err("Cyclic scene hierarchy.".into());
        }
        self.order = order;
        self.matrix_count = count;
        self.weight_offsets = offsets;
        for clip in &self.clips {
            for ch in &clip.channels {
                let node = self.nodes.get(ch.node).ok_or("Invalid animation node.")?;
                let width = match ch.path {
                    Path::Rotation => 4,
                    Path::Weights => node.weights.len(),
                    _ => 3,
                };
                let step = if ch.interpolation == Interpolation::Cubic {
                    3
                } else {
                    1
                };
                if width == 0
                    || ch.times.is_empty()
                    || ch.times[0] < 0.
                    || ch.times.windows(2).any(|w| w[0] >= w[1])
                    || ch.times.iter().chain(&ch.values).any(|x| !x.is_finite())
                    || ch.times.len() * width * step != ch.values.len()
                {
                    return Err(format!("Invalid keyframes in {}.", clip.name));
                }
            }
        }
        Ok(joints)
    }

    pub fn pose(&self, clip: Option<usize>, time: f32) -> Result<Pose> {
        if !time.is_finite() {
            return Err("Invalid animation time.".into());
        }
        let mut local: Vec<_> = self.nodes.iter().map(|n| n.transform).collect();
        let mut weights: Vec<_> = self
            .nodes
            .iter()
            .flat_map(|n| n.weights.iter().copied())
            .collect();
        if let Some(index) = clip {
            let clip = self.clips.get(index).ok_or("Unknown animation clip.")?;
            for ch in &clip.channels {
                let node = &mut local[ch.node];
                let dst: &mut [f32] = match ch.path {
                    Path::Translation => &mut node.translation,
                    Path::Rotation => &mut node.rotation,
                    Path::Scale => &mut node.scale,
                    Path::Weights => {
                        &mut weights[self.weight_offsets[ch.node]..self.weight_offsets[ch.node + 1]]
                    }
                };
                ch.sample(time, dst);
            }
        }
        let mut matrices = vec![[0.; 16]; self.matrix_count];
        for &i in &self.order {
            let n = &self.nodes[i];
            let transform = n.matrix.unwrap_or_else(|| local[i].matrix());
            matrices[i] = n
                .parent
                .map_or(transform, |p| multiply(&matrices[p], &transform));
        }
        // Palettes already map mesh coordinates to world coordinates. Applying
        // the mesh node transform again would double-transform skinned models.
        for skin in &self.skins {
            for (i, (&node, inv)) in skin.joints.iter().zip(&skin.inverse_bind).enumerate() {
                matrices[skin.offset + i] = multiply(&matrices[node], inv);
            }
        }
        if matrices
            .iter()
            .flatten()
            .chain(&weights)
            .any(|v| !v.is_finite())
        {
            return Err("Invalid model transform.".into());
        }
        let bounds = if self.envelopes.is_empty() || clip.is_none() {
            None
        } else {
            let mut bounds = Bounds::default();
            for group in &self.envelopes {
                bounds.union(group.world(&matrices, &weights));
            }
            if bounds
                .packed()
                .iter()
                .any(|v| !v.is_finite() || v.abs() > 1e16)
            {
                return Err("Unrepresentable animation bounds.".into());
            }
            Some(bounds)
        };
        Ok(Pose {
            matrices,
            weights,
            bounds,
        })
    }

    // Choose a steady camera for playback. Bound the total startup work even
    // for a library with many clips. Every sample also carries its own box for
    // exact-time sheets and movements between these framing samples.
    pub fn clip_bounds(&self) -> Vec<Option<[f32; 6]>> {
        let base = self.matrix_count + self.envelopes.iter().map(Envelope::cost).sum::<usize>();
        let work: usize = self
            .clips
            .iter()
            .map(|clip| base + clip.channels.len())
            .sum();
        let steps = (500_000 / work.max(1)).min(17);
        self.clips
            .iter()
            .enumerate()
            .map(|(index, clip)| {
                if steps < 2 {
                    return None;
                }
                let mut bounds = Bounds::default();
                for i in 0..steps {
                    let t = clip.duration * (i as f32 / (steps - 1) as f32);
                    bounds.union(self.pose(Some(index), t).ok()?.bounds?);
                }
                Some(bounds.packed())
            })
            .collect()
    }
}
