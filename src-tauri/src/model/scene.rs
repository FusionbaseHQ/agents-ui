//! Canonical importer output. The renderer gets one binary upload with typed
//! array offsets and a small JSON directory at the end. No float arrays in JSON.
use super::math::{cross, normalize, point, sub, Vec3};
use super::rig::{Joint, Node, Pose, Rig};
use super::source::MIB;
use super::Result;
use serde::Serialize;
use std::collections::HashSet;

pub(super) const MAX_VERTICES: usize = 3_000_000;
pub(super) const MAX_INDICES: usize = 12_000_000;
pub(super) const MAX_PARTS: usize = 16_384;
pub(super) const MAX_MORPHS: usize = 64;
pub(super) const MAX_MORPH_VERTICES: usize = 4_000_000;
pub(super) const MAX_MATERIALS: usize = 4096;
const MAX_UPLOAD: usize = 320 * MIB;

#[derive(Default)]
pub(super) struct Blend {
    pub joints: Vec<[u16; 4]>,
    pub weights: Vec<[f32; 4]>,
}

pub(super) struct Morph {
    pub positions: Vec<Vec3>,
    pub normals: Vec<Vec3>,
    pub tangents: Vec<Vec3>,
}

#[derive(Default, Serialize, Clone, Copy, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub(super) enum Mode {
    #[default]
    Triangles,
    Lines,
    Points,
}

#[derive(Default)]
pub(super) struct Primitive {
    pub mesh: usize,
    pub mode: Mode,
    pub positions: Vec<Vec3>,
    pub normals: Vec<Vec3>,
    pub tangents: Vec<[f32; 4]>,
    pub uv: Vec<[f32; 2]>,
    pub uv1: Vec<[f32; 2]>,
    pub colors: Vec<[u8; 4]>,
    pub blend: [Blend; 2],
    pub indices: Vec<u32>,
    pub morphs: Vec<Morph>,
    pub missing_uv: bool,
    pub missing_normals: bool,
}

impl Primitive {
    fn complete(&mut self) -> Result<()> {
        let n = self.positions.len();
        let stride = match self.mode {
            Mode::Triangles => 3,
            Mode::Lines => 2,
            Mode::Points => 1,
        };
        if n == 0
            || self.indices.is_empty()
            || !self.indices.len().is_multiple_of(stride)
            || self.indices.iter().any(|&i| i as usize >= n)
        {
            return Err("Invalid mesh element count or out-of-range index.".into());
        }
        let valid = |len: usize| len == 0 || len == n;
        if !valid(self.normals.len())
            || !valid(self.tangents.len())
            || !valid(self.uv.len())
            || !valid(self.uv1.len())
            || !valid(self.colors.len())
            || self.morphs.iter().any(|m| {
                !valid(m.positions.len()) || !valid(m.normals.len()) || !valid(m.tangents.len())
            })
            || self
                .blend
                .iter()
                .any(|b| !valid(b.weights.len()) || b.weights.len() != b.joints.len())
        {
            return Err("Vertex attribute sizes do not agree.".into());
        }
        if self
            .positions
            .iter()
            .flatten()
            .any(|x| !x.is_finite() || x.abs() > 1e16)
            || self
                .uv
                .iter()
                .chain(&self.uv1)
                .flatten()
                .any(|x| !x.is_finite())
        {
            return Err("Bad mesh coordinates.".into());
        }
        self.missing_uv |= self.uv.is_empty();
        self.missing_normals |= self.normals.is_empty() || self.normals.contains(&[0.; 3]);
        if self.missing_normals {
            let mut generated = vec![[0.; 3]; n];
            if self.mode == Mode::Triangles {
                for tri in self.indices.chunks_exact(3) {
                    let a = self.positions[tri[0] as usize];
                    let face = cross(
                        sub(self.positions[tri[1] as usize], a),
                        sub(self.positions[tri[2] as usize], a),
                    );
                    for &index in tri {
                        for (v, f) in generated[index as usize].iter_mut().zip(face) {
                            *v += f;
                        }
                    }
                }
            }
            if self.normals.is_empty() {
                self.normals = generated;
            } else {
                for (value, face) in self.normals.iter_mut().zip(generated) {
                    if *value == [0.; 3] {
                        *value = face;
                    }
                }
            }
        }
        for normal in &mut self.normals {
            *normal = normalize(*normal, [0., 1., 0.]);
        }
        if !self.blend[0].weights.is_empty() {
            for i in 0..n {
                let mut sum = 0.;
                for blend in &self.blend {
                    if let Some(w) = blend.weights.get(i) {
                        if w.iter().any(|x| !x.is_finite() || *x < 0.) {
                            return Err("Invalid skin weights.".into());
                        }
                        sum += w.iter().sum::<f32>();
                    }
                }
                if !sum.is_finite() || sum <= f32::EPSILON {
                    return Err("Skin weights must sum to a positive value.".into());
                }
                for blend in &mut self.blend {
                    if let Some(w) = blend.weights.get_mut(i) {
                        for x in w {
                            *x /= sum;
                        }
                    }
                }
            }
        } else if !self.blend[1].weights.is_empty() {
            return Err("Missing primary skin weights.".into());
        }
        Ok(())
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Map {
    pub image: usize,
    pub uv: usize,
    pub offset: [f32; 2],
    pub scale: [f32; 2],
    pub rotation: f32,
    pub wrap: [u32; 2],
    pub nearest: bool,
}
impl Map {
    pub fn new(image: usize) -> Self {
        Self {
            image,
            uv: 0,
            offset: [0.; 2],
            scale: [1.; 2],
            rotation: 0.,
            wrap: [10497; 2],
            nearest: false,
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Material {
    pub name: String,
    pub color: [f32; 4],
    pub metallic: f32,
    pub roughness: f32,
    pub emissive: Vec3,
    pub normal_scale: f32,
    pub occlusion_strength: f32,
    pub base: Option<Map>,
    pub metal_rough: Option<Map>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub roughness_map: Option<Map>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metallic_map: Option<Map>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opacity_map: Option<Map>,
    pub normal: Option<Map>,
    pub ao: Option<Map>,
    pub emission: Option<Map>,
    pub alpha_cutoff: f32,
    pub blend: bool,
    pub unlit: bool,
    pub double_sided: bool,
}
impl Default for Material {
    fn default() -> Self {
        Self {
            name: "Default".into(),
            color: [0.72, 0.75, 0.81, 1.],
            metallic: 0.,
            roughness: 0.54,
            emissive: [0.; 3],
            normal_scale: 1.,
            occlusion_strength: 1.,
            base: None,
            metal_rough: None,
            roughness_map: None,
            metallic_map: None,
            opacity_map: None,
            normal: None,
            ao: None,
            emission: None,
            alpha_cutoff: 0.,
            blend: false,
            unlit: false,
            double_sided: true,
        }
    }
}

impl Material {
    pub fn maps(&self) -> impl Iterator<Item = &Map> {
        [
            &self.base,
            &self.metal_rough,
            &self.roughness_map,
            &self.metallic_map,
            &self.opacity_map,
            &self.normal,
            &self.ao,
            &self.emission,
        ]
        .into_iter()
        .flatten()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Texture {
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub preview_width: u32,
    pub preview_height: u32,
    pub mime: &'static str,
    #[serde(skip)]
    pub bytes: Vec<u8>,
    pub offset: usize,
    pub length: usize,
}

#[derive(Clone, Copy)]
pub(super) struct Instance {
    pub geometry: usize,
    pub node: usize,
    pub material: Option<usize>,
    pub skin: Option<usize>,
}

#[derive(Default)]
pub(super) struct Scene {
    pub rig: Rig,
    pub parts: Vec<Primitive>,
    // Each batch shares a primitive, material and morph weights. Its world
    // matrices are consecutive in the pose packet for gl_InstanceID.
    instances: Vec<(Instance, std::ops::Range<usize>)>,
    pub materials: Vec<Material>,
    pub textures: Vec<Texture>,
    pub warnings: Vec<String>,
    pub metres_per_unit: Option<f32>,
    pub up_axis: Option<&'static str>,
    vertices: usize,
    indices: usize,
    morph_vertices: usize,
    texture_bytes: usize,
    texture_pixels: u64,
}

pub(super) fn label(name: &str) -> String {
    name.chars().filter(|c| !c.is_control()).take(160).collect()
}

pub(super) fn rgba(c: [f32; 4]) -> [u8; 4] {
    c.map(|v| (v.clamp(0., 1.) * 255.).round() as u8)
}

impl Scene {
    pub fn warn(&mut self, message: impl Into<String>) {
        if self.warnings.len() >= 32 {
            return;
        }
        let s = message.into();
        if !self.warnings.contains(&s) {
            self.warnings.push(s);
        }
    }

    pub fn texture(&mut self, bytes: Vec<u8>, name: &str) -> Option<usize> {
        let Some((width, height, mime)) = super::texture::dimensions(&bytes) else {
            self.warn(format!("Unsupported or invalid texture {}.", label(name)));
            return None;
        };
        if width == 0 || height == 0 || self.textures.len() >= 256 {
            self.warn("Invalid image dimensions or too many textures.");
            return None;
        }
        // Keep the source resolution in the budget. Decode one large map
        // at a time and cap its GPU allocation, including 8K square maps.
        let divisor = if u64::from(width) * u64::from(height) > 32 * 1024 * 1024 {
            2
        } else {
            1
        };
        let preview_width = width.div_ceil(divisor);
        let preview_height = height.div_ceil(divisor);
        let pixels = u64::from(preview_width) * u64::from(preview_height);
        let skip = width > 8192
            || height > 8192
            || self.texture_pixels + pixels > 96 * 1024 * 1024
            || self.texture_bytes + bytes.len() > 128 * MIB;
        if skip {
            self.warn(format!(
                "Texture {} exceeds the preview budget. Using material factors.",
                label(name)
            ));
        } else {
            if divisor > 1 {
                self.warn(format!(
                    "Previewing {} at {preview_width} × {preview_height}.",
                    label(name)
                ));
            }
            self.texture_pixels += pixels;
            self.texture_bytes += bytes.len();
        }
        let index = self.textures.len();
        let bytes = if skip { vec![] } else { bytes };
        self.textures.push(Texture {
            name: label(name),
            width,
            height,
            preview_width: if skip { 0 } else { preview_width },
            preview_height: if skip { 0 } else { preview_height },
            mime,
            length: bytes.len(),
            bytes,
            offset: 0,
        });
        (!skip).then_some(index)
    }

    pub fn material(&mut self, material: Material) -> Result<usize> {
        if self.materials.len() >= MAX_MATERIALS {
            return Err("Too many materials.".into());
        }
        if material
            .color
            .iter()
            .chain(&material.emissive)
            .copied()
            .chain([
                material.metallic,
                material.roughness,
                material.normal_scale,
                material.occlusion_strength,
                material.alpha_cutoff,
            ])
            .any(|x| !x.is_finite())
        {
            return Err("Non-finite material properties.".into());
        }
        let id = self.materials.len();
        self.materials.push(material);
        Ok(id)
    }

    pub fn part(&mut self, mut part: Primitive) -> Result<usize> {
        self.vertices += part.positions.len();
        self.indices += part.indices.len();
        self.morph_vertices += part.positions.len() * part.morphs.len();
        if self.vertices > MAX_VERTICES
            || self.indices > MAX_INDICES
            || self.parts.len() >= MAX_PARTS
            || part.morphs.len() > MAX_MORPHS
            || self.morph_vertices > MAX_MORPH_VERTICES
        {
            return Err("This model exceeds the geometry preview budget.".into());
        }
        part.complete()?;
        let i = self.parts.len();
        self.parts.push(part);
        Ok(i)
    }

    pub fn instance(&mut self, instance: Instance) -> Result<()> {
        let node = instance.node;
        self.batch(instance, node..node + 1)
    }

    pub fn batch(&mut self, instance: Instance, nodes: std::ops::Range<usize>) -> Result<()> {
        if self.instances.len() >= MAX_PARTS || nodes.is_empty() {
            return Err("Too many mesh instances.".into());
        }
        self.instances.push((instance, nodes));
        Ok(())
    }

    pub fn add_static(&mut self, part: Primitive, material: Option<usize>) -> Result<()> {
        let geometry = self.part(part)?;
        self.instance(Instance {
            geometry,
            node: 0,
            material,
            skin: None,
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Draw {
    geometry: usize,
    node: usize,
    instances: usize,
    palette: Option<usize>,
    weights: usize,
    material: Option<usize>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Budget {
    triangles: usize,
    vertices: usize,
    submitted_vertices: usize,
    meshes: usize,
    materials: usize,
    draw_calls: usize,
    points: usize,
    lines: usize,
    missing_normals: usize,
    missing_uv: usize,
    min: Vec3,
    max: Vec3,
    dimensions: Vec3,
}

fn transform_vertex(part: &Primitive, i: usize, pose: &Pose, draw: &Draw, node: usize) -> Vec3 {
    let mut p = part.positions[i];
    for (m, weight) in part.morphs.iter().zip(&pose.weights[draw.weights..]) {
        if *weight != 0. && !m.positions.is_empty() {
            for (v, d) in p.iter_mut().zip(m.positions[i]) {
                *v += d * weight;
            }
        }
    }
    if let Some(first) = draw.palette {
        let mut world = [0.; 3];
        for b in &part.blend {
            if b.joints.is_empty() {
                continue;
            }
            for (j, w) in b.joints[i].iter().zip(b.weights[i]) {
                if w > 0. {
                    let v = point(&pose.matrices[first + usize::from(*j)], p);
                    for k in 0..3 {
                        world[k] += v[k] * w;
                    }
                }
            }
        }
        world
    } else {
        point(&pose.matrices[node], p)
    }
}

impl Scene {
    fn budget(&mut self, pose: &Pose) -> Result<(Budget, Vec<Draw>)> {
        let mut stats = Budget {
            min: [f32::INFINITY; 3],
            max: [f32::NEG_INFINITY; 3],
            ..Default::default()
        };
        let mut meshes = HashSet::new();
        let mut materials = HashSet::new();
        let mut seen = HashSet::new();
        let mut draws = Vec::with_capacity(self.instances.len());
        let mut elements = 0;
        let mut morph_work = 0;
        let mut missing_second_uv = false;
        let mut motion = (!self.rig.clips.is_empty()).then(super::bounds::Envelopes::default);
        for (inst, nodes) in &self.instances {
            if nodes.end > self.rig.nodes.len() {
                return Err("Unknown mesh transform.".into());
            }
            let part = self.parts.get(inst.geometry).ok_or("Unknown geometry.")?;
            let n = part.positions.len();
            let node = self.rig.nodes.get(inst.node).ok_or("Unknown mesh node.")?;
            if !part.morphs.is_empty() && node.weights.len() != part.morphs.len() {
                return Err("Morph target count mismatch.".into());
            }
            let palette = if let Some(index) = inst.skin {
                let skin = self.rig.skins.get(index).ok_or("Unknown skin.")?;
                if part.blend[0].joints.is_empty()
                    || part
                        .blend
                        .iter()
                        .flat_map(|b| &b.joints)
                        .flatten()
                        .any(|&j| usize::from(j) >= skin.joints.len())
                {
                    return Err("Missing or invalid skin joint indices.".into());
                }
                Some(skin.offset)
            } else {
                None
            };
            if let Some(id) = inst.material {
                let material = self.materials.get(id).ok_or("Unknown material.")?;
                if part.uv1.is_empty() {
                    missing_second_uv |= material.maps().any(|map| map.uv == 1);
                }
                materials.insert(id);
            }
            if seen.insert(inst.geometry) {
                meshes.insert(part.mesh);
                stats.vertices += n;
                stats.missing_normals += usize::from(part.missing_normals);
                stats.missing_uv += usize::from(part.missing_uv);
            }
            let count = part.indices.len() * nodes.len();
            match part.mode {
                Mode::Triangles => stats.triangles += count / 3,
                Mode::Lines => stats.lines += count / 2,
                Mode::Points => stats.points += count,
            }
            stats.submitted_vertices += n * nodes.len();
            elements += count;
            morph_work += part.morphs.len() * n * nodes.len();
            if stats.submitted_vertices > 12_000_000
                || elements > 36_000_000
                || morph_work > 16_000_000
            {
                return Err("The instanced scene exceeds the rendering budget.".into());
            }
            let draw = Draw {
                geometry: inst.geometry,
                node: nodes.start,
                instances: nodes.len(),
                material: inst.material,
                palette,
                weights: self.rig.weight_offsets[inst.node],
            };
            // Ignore vertices unused by the index buffer. Shared geometry can
            // have different transforms, default morph weights or skins.
            let mut used = vec![false; n];
            for &index in &part.indices {
                let i = index as usize;
                if std::mem::replace(&mut used[i], true) {
                    continue;
                }
                for node in nodes.clone() {
                    let p = transform_vertex(part, i, pose, &draw, node);
                    if let Some(motion) = motion.as_mut() {
                        motion.vertex(part, i, node, draw.palette, draw.weights)?;
                    }
                    for (axis, x) in p.into_iter().enumerate() {
                        if !x.is_finite() || x.abs() > 1e16 {
                            return Err("Unrepresentable scene bounds.".into());
                        }
                        stats.min[axis] = stats.min[axis].min(x);
                        stats.max[axis] = stats.max[axis].max(x);
                    }
                }
            }
            draws.push(draw);
        }
        if let Some(motion) = motion {
            self.rig.envelopes = motion.groups;
        }
        stats.draw_calls = draws.len();
        stats.materials = materials.len();
        stats.meshes = meshes.len();
        stats.dimensions = sub(stats.max, stats.min);
        if stats.missing_normals > 0 {
            self.warn(format!(
                "Missing normals on {} primitive(s). Preview normals generated.",
                stats.missing_normals
            ));
        }
        if stats.missing_uv > 0 {
            self.warn(format!("Missing UVs on {} primitive(s).", stats.missing_uv));
        }
        if missing_second_uv {
            self.warn("A material uses a missing second UV set (TEXCOORD_1). The affected maps are omitted.");
        }
        Ok((stats, draws))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Geometry {
    mode: Mode,
    missing_uv: bool,
    position: usize,
    normal: usize,
    tangent: Option<usize>,
    uv: Option<usize>,
    uv1: Option<usize>,
    color: Option<usize>,
    joints: [Option<usize>; 2],
    weights: [Option<usize>; 2],
    vertices: usize,
    indices: usize,
    count: usize,
    morph: usize,
    morph_stride: usize,
    targets: usize,
}

struct Buffer(Vec<u8>);

impl Buffer {
    fn floats<const N: usize>(&mut self, values: &[[f32; N]]) -> Option<usize> {
        if values.is_empty() {
            return None;
        }
        let offset = self.0.len();
        for f in values.iter().flatten() {
            self.0.extend_from_slice(&f.to_le_bytes());
        }
        Some(offset)
    }

    fn geometry(&mut self, p: Primitive) -> Result<Geometry> {
        let vertices = p.positions.len();
        let count = p.indices.len();
        let targets = p.morphs.len();
        let morph_stride = if p.morphs.iter().any(|m| !m.tangents.is_empty()) {
            3
        } else {
            2
        };
        let bytes = vertices * (24 + targets * morph_stride * 16)
            + p.tangents.len() * 16
            + count * 4
            + (p.uv.len() + p.uv1.len()) * 8
            + p.colors.len() * 4
            + p.blend.iter().map(|b| b.joints.len() * 24).sum::<usize>();
        if bytes + self.0.len() > MAX_UPLOAD {
            return Err("Geometry exceeds upload limit.".into());
        }
        self.0
            .try_reserve(bytes)
            .map_err(|_| "Insufficient memory for preview.")?;
        let position = self.floats(&p.positions).ok_or("Missing positions.")?;
        let normal = self.floats(&p.normals).ok_or("Missing normals.")?;
        let tangent = self.floats(&p.tangents);
        let uv = self.floats(&p.uv);
        let uv1 = self.floats(&p.uv1);
        let color = (!p.colors.is_empty()).then_some(self.0.len());
        self.0.extend(p.colors.into_iter().flatten());
        let mut joints = [None; 2];
        let mut weights = [None; 2];
        for (i, b) in p.blend.iter().enumerate() {
            joints[i] = (!b.joints.is_empty()).then_some(self.0.len());
            for j in b.joints.iter().flatten() {
                self.0.extend_from_slice(&j.to_le_bytes());
            }
            weights[i] = self.floats(&b.weights);
        }
        let indices = self.0.len();
        for i in p.indices {
            self.0.extend_from_slice(&i.to_le_bytes());
        }
        let morph = self.0.len();
        for m in p.morphs {
            for i in 0..vertices {
                for values in [&m.positions, &m.normals, &m.tangents]
                    .into_iter()
                    .take(morph_stride)
                {
                    let d = values.get(i).copied().unwrap_or_default();
                    for f in d {
                        self.0.extend_from_slice(&f.to_le_bytes());
                    }
                    self.0.extend_from_slice(&[0; 4]);
                }
            }
        }
        Ok(Geometry {
            mode: p.mode,
            missing_uv: p.missing_uv,
            vertices,
            position,
            normal,
            tangent,
            uv,
            uv1,
            color,
            joints,
            weights,
            indices,
            count,
            morph,
            morph_stride,
            targets,
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Directory<'a> {
    format: &'a str,
    budget: Budget,
    metres_per_unit: Option<f32>,
    up_axis: Option<&'static str>,
    warnings: Vec<String>,
    geometry: Vec<Geometry>,
    draws: Vec<Draw>,
    materials: Vec<Material>,
    textures: Vec<Texture>,
    pose: usize,
    matrices: usize,
    weights: usize,
    joints: Vec<Joint>,
    clips: &'a [super::rig::Clip],
    clip_bounds: Vec<Option<[f32; 6]>>,
}

impl Scene {
    pub fn pack(mut self, format: &str) -> Result<(Vec<u8>, Rig)> {
        if self.instances.is_empty() {
            return Err("No visible mesh or point data in this scene.".into());
        }
        if self.rig.nodes.is_empty() {
            self.rig.nodes.push(Node::default());
        }
        let joints = self.rig.prepare()?;
        let rest = self.rig.pose(None, 0.)?;
        let (budget, draws) = self.budget(&rest)?;
        let mut packet = Buffer(b"A3D1\0\0\0\0".to_vec());
        let pose = packet.0.len();
        packet.0.extend(rest.to_bytes());
        let geometry = self
            .parts
            .into_iter()
            .map(|p| packet.geometry(p))
            .collect::<Result<Vec<_>>>()?;
        for tex in &mut self.textures {
            tex.offset = packet.0.len();
            if tex.offset + tex.length > MAX_UPLOAD {
                return Err("Textures exceed upload limit.".into());
            }
            packet.0.append(&mut tex.bytes);
        }
        let directory = Directory {
            format,
            budget,
            metres_per_unit: self.metres_per_unit,
            up_axis: self.up_axis,
            warnings: self.warnings,
            geometry,
            draws,
            materials: self.materials,
            textures: self.textures,
            pose,
            matrices: rest.matrices.len(),
            weights: rest.weights.len(),
            joints,
            clips: &self.rig.clips,
            clip_bounds: self.rig.clip_bounds(),
        };
        let offset = packet.0.len() as u32;
        packet.0[4..8].copy_from_slice(&offset.to_le_bytes());
        serde_json::to_writer(&mut packet.0, &directory).map_err(|err| err.to_string())?;
        Ok((packet.0, self.rig))
    }
}
