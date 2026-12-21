//! Animation framing without keeping the vertex buffers on the CPU. A skinned
//! point is a convex combination of joint-transformed positions, so enclosing
//! each joint's affected vertices also encloses the blended result.
use super::math::{Mat4, Vec3};
use super::scene::Primitive;
use super::Result;
use std::collections::HashMap;

#[derive(Clone, Copy)]
pub(super) struct Bounds {
    min: Vec3,
    max: Vec3,
}

impl Default for Bounds {
    fn default() -> Self {
        Self {
            min: [f32::INFINITY; 3],
            max: [f32::NEG_INFINITY; 3],
        }
    }
}

impl Bounds {
    pub fn include(&mut self, pt: Vec3) {
        for (i, v) in pt.into_iter().enumerate() {
            self.min[i] = self.min[i].min(v);
            self.max[i] = self.max[i].max(v);
        }
    }

    pub fn union(&mut self, other: Self) {
        self.include(other.min);
        self.include(other.max);
    }

    pub fn packed(self) -> [f32; 6] {
        let [a, b, c] = self.min;
        let [d, e, f] = self.max;
        [a, b, c, d, e, f]
    }

    fn displace(&mut self, delta: &Self, weight: f32) {
        for axis in 0..3 {
            let a = weight * delta.min[axis];
            let b = weight * delta.max[axis];
            self.min[axis] += a.min(b);
            self.max[axis] += a.max(b);
        }
    }

    fn transformed(&self, matrix: &Mat4) -> Self {
        let offset = [matrix[12], matrix[13], matrix[14]];
        let mut world = Self {
            min: offset,
            max: offset,
        };
        for axis in 0..3 {
            for row in 0..3 {
                let v = matrix[axis * 4 + row];
                let a = self.min[axis] * v;
                let b = self.max[axis] * v;
                world.min[row] += a.min(b);
                world.max[row] += a.max(b);
            }
        }
        world
    }
}

pub(super) struct Envelope {
    matrix: usize,
    weights: usize,
    base: Bounds,
    morphs: Vec<Bounds>,
}

impl Envelope {
    pub fn world(&self, matrices: &[Mat4], weights: &[f32]) -> Bounds {
        let mut bounds = self.base;
        for (m, &weight) in self.morphs.iter().zip(&weights[self.weights..]) {
            if weight != 0. {
                bounds.displace(m, weight);
            }
        }
        bounds.transformed(&matrices[self.matrix])
    }

    pub fn cost(&self) -> usize {
        1 + self.morphs.len()
    }
}

#[derive(Default)]
pub(super) struct Envelopes {
    by_matrix: HashMap<(usize, usize, usize), usize>,
    pub groups: Vec<Envelope>,
    ranges: usize,
}

impl Envelopes {
    pub fn vertex(
        &mut self,
        part: &Primitive,
        index: usize,
        node: usize,
        palette: Option<usize>,
        weights: usize,
    ) -> Result<()> {
        // Primitives with no shape keys can share one box per matrix.
        let weights = if part.morphs.is_empty() { 0 } else { weights };
        let mut record = |matrix| -> Result<()> {
            let key = (matrix, weights, part.morphs.len());
            let slot = if let Some(&slot) = self.by_matrix.get(&key) {
                slot
            } else {
                self.ranges += 1 + part.morphs.len();
                if self.ranges > 262_144 {
                    return Err(
                        "The animated scene has too many independent bone and morph combinations."
                            .into(),
                    );
                }
                let slot = self.groups.len();
                self.groups.push(Envelope {
                    matrix,
                    weights,
                    base: Bounds::default(),
                    morphs: vec![Bounds::default(); part.morphs.len()],
                });
                self.by_matrix.insert(key, slot);
                slot
            };
            let group = &mut self.groups[slot];
            group.base.include(part.positions[index]);
            for (bound, morph) in group.morphs.iter_mut().zip(&part.morphs) {
                bound.include(morph.positions.get(index).copied().unwrap_or_default());
            }
            Ok(())
        };
        if let Some(first) = palette {
            for blend in &part.blend {
                if let Some(joints) = blend.joints.get(index) {
                    for (joint, weight) in joints.iter().zip(blend.weights[index]) {
                        if weight > 0. {
                            record(first + usize::from(*joint))?;
                        }
                    }
                }
            }
        } else {
            record(node)?;
        }
        Ok(())
    }
}
