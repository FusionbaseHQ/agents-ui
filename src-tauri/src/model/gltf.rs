//! glTF 2.0 and GLB, including external buffers, sparse and interleaved
//! attributes, scene instancing, morph targets and animation samplers.
use super::math::{Transform, IDENTITY};
use super::rig::{Channel, Clip, Interpolation, Node, Path, Skin};
use super::scene::{
    label, rgba, Blend, Instance, Map, Material, Mode, Morph, Primitive, Scene, MAX_INDICES,
    MAX_MATERIALS, MAX_MORPHS, MAX_MORPH_VERTICES, MAX_PARTS, MAX_VERTICES,
};
use super::source::{Resource, Source, MIB};
use super::Result;
use serde_json::Value;
use std::borrow::Cow;
use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::ops::Range;

fn number(value: &Value) -> Result<usize> {
    value
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(|| "Expected a glTF index or length.".into())
}
fn optional(value: &Value) -> Result<Option<usize>> {
    if value.is_null() {
        Ok(None)
    } else {
        number(value).map(Some)
    }
}
fn list<'a>(value: &'a Value, name: &str) -> Result<&'a [Value]> {
    match value.get(name) {
        None => Ok(&[]),
        Some(v) => v
            .as_array()
            .map(Vec::as_slice)
            .ok_or_else(|| format!("Invalid glTF {name}.")),
    }
}
fn scalar(v: &Value, default: f32) -> Result<f32> {
    if v.is_null() {
        return Ok(default);
    }
    v.as_f64()
        .map(|n| n as f32)
        .filter(|n| n.is_finite())
        .ok_or_else(|| "Expected a finite glTF number.".into())
}
fn vector<const N: usize>(v: &Value, default: [f32; N]) -> Result<[f32; N]> {
    if v.is_null() {
        return Ok(default);
    }
    let a = v
        .as_array()
        .filter(|v| v.len() == N)
        .ok_or("Invalid glTF vector size.")?;
    let mut result = default;
    for (out, value) in result.iter_mut().zip(a) {
        *out = scalar(value, 0.)?;
    }
    Ok(result)
}
fn named(v: &Value, what: &str, id: usize) -> String {
    v["name"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(label)
        .unwrap_or_else(|| format!("{what} {}", id + 1))
}

fn le_u32(bytes: &[u8]) -> Result<usize> {
    Ok(u32::from_le_bytes(
        bytes
            .get(..4)
            .ok_or("Truncated GLB header.")?
            .try_into()
            .map_err(|_| "Invalid GLB length.")?,
    ) as usize)
}

fn chunks(bytes: &[u8]) -> Result<(&[u8], Option<&[u8]>)> {
    if !bytes.starts_with(b"glTF") {
        return Ok((bytes.strip_prefix(&[239, 187, 191]).unwrap_or(bytes), None));
    }
    if bytes.len() < 20 || le_u32(&bytes[4..])? != 2 || le_u32(&bytes[8..])? != bytes.len() {
        return Err("Invalid GLB size or version. Export glTF 2.0.".into());
    }
    let mut rest = &bytes[12..];
    let mut json = None;
    let mut bin = None;
    while !rest.is_empty() {
        let len = le_u32(rest)?;
        let tag = rest.get(4..8).ok_or("Truncated GLB chunk.")?;
        let data = rest.get(8..8 + len).ok_or("Truncated GLB payload.")?;
        if len % 4 != 0 || (json.is_none() && tag != b"JSON") {
            return Err("Invalid GLB chunk order or alignment.".into());
        }
        match tag {
            b"JSON" if json.is_none() => json = Some(data),
            b"BIN\0" if bin.is_none() => bin = Some(data),
            b"JSON" | b"BIN\0" => return Err("Duplicate GLB chunk.".into()),
            _ => {}
        }
        rest = &rest[8 + len..];
    }
    Ok((json.ok_or("Missing glTF data.")?, bin))
}

// A small JSON document can contain millions of tiny maps, long before
// accessor limits apply. Bound structural work independently of data URIs.
fn document(bytes: &[u8]) -> Result<Value> {
    let mut budget = 2_000_000usize;
    let mut quoted = false;
    let mut escaped = false;
    for &byte in bytes {
        if escaped {
            escaped = false;
        } else if quoted && byte == b'\\' {
            escaped = true;
        } else if byte == b'"' {
            quoted = !quoted;
        } else if !quoted {
            let cost = match byte {
                b'{' => 8,
                b'[' => 3,
                b',' => 1,
                _ => continue,
            };
            budget = budget
                .checked_sub(cost)
                .ok_or("glTF metadata exceeds preview limits.")?;
        }
    }
    serde_json::from_slice(bytes).map_err(|err| format!("Invalid glTF document ({err})"))
}

struct Reader<'a> {
    root: &'a Value,
    buffers: Vec<Cow<'a, [u8]>>,
    budget: Cell<usize>,
}

fn component_size(ty: usize) -> Result<usize> {
    match ty {
        5120 | 5121 => Ok(1),
        5122 | 5123 => Ok(2),
        5125 | 5126 => Ok(4),
        _ => Err("Unknown glTF component type.".into()),
    }
}
fn component(data: &[u8], ty: usize, normalized: bool) -> f32 {
    match ty {
        5120 => {
            let v = data[0] as i8 as f32;
            if normalized {
                (v / 127.).max(-1.)
            } else {
                v
            }
        }
        5121 => {
            let v = data[0] as f32;
            if normalized {
                v / 255.
            } else {
                v
            }
        }
        5122 => {
            let v = i16::from_le_bytes([data[0], data[1]]) as f32;
            if normalized {
                (v / 32767.).max(-1.)
            } else {
                v
            }
        }
        5123 => {
            let v = u16::from_le_bytes([data[0], data[1]]) as f32;
            if normalized {
                v / 65535.
            } else {
                v
            }
        }
        5125 => u32::from_le_bytes([data[0], data[1], data[2], data[3]]) as f32,
        _ => f32::from_le_bytes([data[0], data[1], data[2], data[3]]),
    }
}

fn section(bytes: &[u8], at: usize, len: usize) -> Result<&[u8]> {
    bytes
        .get(at..)
        .and_then(|x| x.get(..len))
        .ok_or_else(|| "Accessor exceeds its glTF buffer.".into())
}

impl<'a> Reader<'a> {
    fn load(source: &mut Source, root: &'a Value, mut bin: Option<&'a [u8]>) -> Result<Self> {
        let mut buffers = Vec::new();
        for b in list(root, "buffers")? {
            if buffers.len() >= 128 {
                return Err("Too many glTF buffers.".into());
            }
            let length = number(&b["byteLength"])?;
            let mut data = if let Some(uri) = b["uri"].as_str() {
                Cow::Owned(source.resource(uri, Resource::Buffer)?)
            } else {
                Cow::Borrowed(bin.take().ok_or("Missing binary glTF buffer.")?)
            };
            if data.len() < length {
                return Err("Truncated glTF buffer.".into());
            }
            match &mut data {
                Cow::Owned(v) => v.truncate(length),
                Cow::Borrowed(v) => *v = &v[..length],
            }
            buffers.push(data);
        }
        Ok(Self {
            root,
            buffers,
            budget: Cell::new(416 * MIB),
        })
    }
    fn view(&self, id: usize) -> Result<(&[u8], Option<usize>)> {
        let view = list(self.root, "bufferViews")?
            .get(id)
            .ok_or("Unknown glTF buffer view.")?;
        let bytes = self
            .buffers
            .get(number(&view["buffer"])?)
            .ok_or("Unknown glTF buffer.")?;
        let offset = optional(&view["byteOffset"])?.unwrap_or(0);
        let len = number(&view["byteLength"])?;
        Ok((section(bytes, offset, len)?, optional(&view["byteStride"])?))
    }
    fn accessor(&self, id: usize) -> Result<&Value> {
        list(self.root, "accessors")?
            .get(id)
            .ok_or_else(|| "Unknown glTF accessor.".into())
    }
    fn values<const N: usize>(&self, id: usize, limit: usize) -> Result<Vec<[f32; N]>> {
        let a = self.accessor(id)?;
        let count = number(&a["count"])?;
        let layout = match N {
            1 => "SCALAR",
            2 => "VEC2",
            3 => "VEC3",
            4 => "VEC4",
            16 => "MAT4",
            _ => return Err("Invalid glTF field size.".into()),
        };
        if a["type"] != layout || count == 0 || count > limit {
            return Err(format!("Invalid or oversized {layout} accessor."));
        }
        let cost = count * N * 4;
        self.budget.set(
            self.budget
                .get()
                .checked_sub(cost)
                .ok_or("Decoded glTF buffers exceed the preview budget.")?,
        );
        let ty = number(&a["componentType"])?;
        let width = component_size(ty)?;
        let normalized = a["normalized"].as_bool().unwrap_or(false);
        if normalized && matches!(ty, 5125 | 5126) {
            return Err("Invalid normalized glTF attribute.".into());
        }
        let read = |b: &[u8]| -> Result<[f32; N]> {
            let row = std::array::from_fn(|i| component(&b[i * width..], ty, normalized));
            if row.iter().any(|x| !x.is_finite()) {
                return Err("Non-finite glTF data.".into());
            }
            Ok(row)
        };
        let mut out = if let Some(view) = optional(&a["bufferView"])? {
            let (bytes, stride) = self.view(view)?;
            let stride = stride.unwrap_or(N * width);
            if !(N * width..=252).contains(&stride) || stride % width != 0 {
                return Err("Invalid glTF byte stride.".into());
            }
            let data = section(
                bytes,
                optional(&a["byteOffset"])?.unwrap_or(0),
                stride * (count - 1) + N * width,
            )?;
            let mut values = Vec::with_capacity(count);
            for row in data.chunks(stride) {
                values.push(read(row)?);
            }
            values
        } else {
            vec![[0.; N]; count]
        };
        if let Some(sparse) = a.get("sparse") {
            let n = number(&sparse["count"])?;
            if n > count {
                return Err("Sparse glTF attribute exceeds accessor length.".into());
            }
            let ind = &sparse["indices"];
            let val = &sparse["values"];
            let index_type = number(&ind["componentType"])?;
            if !matches!(index_type, 5121 | 5123 | 5125) {
                return Err("Invalid sparse index type.".into());
            }
            let step = component_size(index_type)?;
            let keys = section(
                self.view(number(&ind["bufferView"])?)?.0,
                optional(&ind["byteOffset"])?.unwrap_or(0),
                n * step,
            )?;
            let data = section(
                self.view(number(&val["bufferView"])?)?.0,
                optional(&val["byteOffset"])?.unwrap_or(0),
                n * N * width,
            )?;
            let mut last = None;
            for (key, row) in keys.chunks_exact(step).zip(data.chunks_exact(N * width)) {
                let i = component(key, index_type, false) as usize;
                if i >= count || last.is_some_and(|prev| prev >= i) {
                    return Err("Invalid sparse glTF indices.".into());
                }
                out[i] = read(row)?;
                last = Some(i);
            }
        }
        Ok(out)
    }
    fn attr<const N: usize>(&self, a: &Value, key: &str, count: usize) -> Result<Vec<[f32; N]>> {
        let Some(id) = optional(&a[key])? else {
            return Ok(vec![]);
        };
        let values = self.values(id, count)?;
        if values.len() != count {
            return Err(format!("Unexpected {key} length."));
        }
        Ok(values)
    }
}

fn materials(source: &mut Source, reader: &Reader<'_>, scene: &mut Scene) -> Result<()> {
    let root = reader.root;
    let images = list(root, "images")?;
    if images.len() > 256
        || list(root, "materials")?.len() > MAX_MATERIALS
        || list(root, "textures")?.len() > 2048
    {
        return Err("Too many glTF materials or images.".into());
    }
    let mut image_ids = Vec::new();
    let mut encoded = 0;
    for (i, v) in images.iter().enumerate() {
        source.check()?;
        let name = named(v, "Image", i);
        let bytes = if let Some(view) = optional(&v["bufferView"])? {
            let data = reader.view(view)?.0;
            if data.len() > 64 * MIB || encoded + data.len() > 128 * MIB {
                Err("Embedded texture budget exceeded.".into())
            } else {
                encoded += data.len();
                Ok(data.to_vec())
            }
        } else if let Some(uri) = v["uri"].as_str() {
            source.resource(uri, Resource::Texture)
        } else {
            Err("Missing image source.".into())
        };
        let index = match bytes {
            Ok(data) => scene.texture(data, &name),
            Err(_) => {
                scene.warn(format!("Could not load {name}. Using material factors."));
                None
            }
        };
        image_ids.push(index);
    }
    let mut textures = Vec::new();
    for t in list(root, "textures")? {
        let webp = optional(&t["extensions"]["EXT_texture_webp"]["source"])?;
        let regular = optional(&t["source"])?;
        let image = [webp, regular]
            .into_iter()
            .flatten()
            .find_map(|i| image_ids.get(i).copied().flatten());
        let Some(image) = image else {
            scene.warn("Some material textures are missing or unsupported.");
            textures.push(None);
            continue;
        };
        let mut map = Map::new(image);
        if let Some(i) = optional(&t["sampler"])? {
            let s = list(root, "samplers")?
                .get(i)
                .ok_or("Unknown glTF sampler.")?;
            for (j, key) in ["wrapS", "wrapT"].iter().enumerate() {
                if let Some(v @ (33071 | 33648 | 10497)) = s[*key].as_u64() {
                    map.wrap[j] = v as u32;
                }
            }
            map.nearest = s["magFilter"] == 9728;
        }
        textures.push(Some(map));
    }
    let map = |info: &Value| -> Result<Option<Map>> {
        let Some(index) = optional(&info["index"])? else {
            return Ok(None);
        };
        let Some(mut map) = textures.get(index).ok_or("Unknown glTF texture.")?.clone() else {
            return Ok(None);
        };
        let transform = &info["extensions"]["KHR_texture_transform"];
        map.uv = optional(&transform["texCoord"])?
            .or(optional(&info["texCoord"])?)
            .unwrap_or(0);
        map.offset = vector(&transform["offset"], [0.; 2])?;
        map.scale = vector(&transform["scale"], [1.; 2])?;
        map.rotation = scalar(&transform["rotation"], 0.)?;
        Ok(Some(map))
    };
    for (i, m) in list(root, "materials")?.iter().enumerate() {
        let p = &m["pbrMetallicRoughness"];
        let emission = scalar(
            &m["extensions"]["KHR_materials_emissive_strength"]["emissiveStrength"],
            1.,
        )?;
        let mat = Material {
            name: named(m, "Material", i),
            color: vector(&p["baseColorFactor"], [1.; 4])?,
            metallic: scalar(&p["metallicFactor"], 1.)?,
            roughness: scalar(&p["roughnessFactor"], 1.)?,
            base: map(&p["baseColorTexture"])?,
            metal_rough: map(&p["metallicRoughnessTexture"])?,
            normal: map(&m["normalTexture"])?,
            normal_scale: scalar(&m["normalTexture"]["scale"], 1.)?,
            ao: map(&m["occlusionTexture"])?,
            occlusion_strength: scalar(&m["occlusionTexture"]["strength"], 1.)?,
            emissive: vector(&m["emissiveFactor"], [0.; 3])?.map(|v| v * emission),
            emission: map(&m["emissiveTexture"])?,
            alpha_cutoff: if m["alphaMode"] == "MASK" {
                scalar(&m["alphaCutoff"], 0.5)?
            } else {
                0.
            },
            blend: m["alphaMode"] == "BLEND",
            double_sided: m["doubleSided"].as_bool().unwrap_or(false),
            unlit: m["extensions"].get("KHR_materials_unlit").is_some(),
            ..Default::default()
        };
        if mat.maps().any(|m| m.uv > 1) {
            scene.warn("Only the first two UV sets are available in the preview.");
        }
        scene.material(mat)?;
    }
    Ok(())
}

fn elements(mode: usize, mut src: Vec<u32>) -> Result<(Mode, Vec<u32>)> {
    match mode {
        0 => Ok((Mode::Points, src)),
        1 => Ok((Mode::Lines, src)),
        4 => Ok((Mode::Triangles, src)),
        2 | 3 if src.len() >= 2 && src.len() <= MAX_INDICES / 2 => {
            if mode == 2 {
                src.push(src[0]);
            }
            Ok((Mode::Lines, src.windows(2).flatten().copied().collect()))
        }
        5 | 6 if src.len() >= 3 && src.len() - 2 <= MAX_INDICES / 3 => {
            let mut out = Vec::with_capacity((src.len() - 2) * 3);
            for i in 2..src.len() {
                let a = if mode == 6 { src[0] } else { src[i - 2] };
                let b = src[i - 1];
                let c = src[i];
                if a != b && b != c && a != c {
                    out.extend(if mode == 5 && i % 2 == 1 {
                        [b, a, c]
                    } else {
                        [a, b, c]
                    });
                }
            }
            Ok((Mode::Triangles, out))
        }
        _ => Err("Unknown or oversized glTF primitive.".into()),
    }
}

fn primitive(reader: &Reader<'_>, mesh: usize, p: &Value, scene: &mut Scene) -> Result<usize> {
    let a = &p["attributes"];
    if p["extensions"].get("KHR_draco_mesh_compression").is_some() {
        let position = reader.accessor(number(&a["POSITION"])?)?;
        if position.get("bufferView").is_none() && position.get("sparse").is_none() {
            return Err("Export this model with Draco compression disabled.".into());
        }
    }
    let positions = reader.values::<3>(number(&a["POSITION"])?, MAX_VERTICES)?;
    let n = positions.len();
    let src = if let Some(id) = optional(&p["indices"])? {
        let accessor = reader.accessor(id)?;
        if !matches!(number(&accessor["componentType"])?, 5121 | 5123 | 5125)
            || accessor["normalized"] == true
        {
            return Err("Invalid glTF index type.".into());
        }
        let indices = reader.values::<1>(id, MAX_INDICES)?;
        if indices.iter().any(|[x]| *x >= n as f32) {
            return Err("Mesh index out of bounds.".into());
        }
        indices.into_iter().map(|[v]| v as u32).collect()
    } else {
        (0..n as u32).collect()
    };
    let (mode, indices) = elements(optional(&p["mode"])?.unwrap_or(4), src)?;
    let colors = if let Some(id) = optional(&a["COLOR_0"])? {
        if reader.accessor(id)?["type"] == "VEC3" {
            reader
                .values::<3>(id, n)?
                .into_iter()
                .map(|[r, g, b]| rgba([r, g, b, 1.]))
                .collect()
        } else {
            reader.values::<4>(id, n)?.into_iter().map(rgba).collect()
        }
    } else {
        vec![]
    };
    let mut blend = [Blend::default(), Blend::default()];
    for (i, b) in blend.iter_mut().enumerate() {
        let name = if i == 0 { "JOINTS_0" } else { "JOINTS_1" };
        if let Some(id) = optional(&a[name])? {
            let acc = reader.accessor(id)?;
            if !matches!(number(&acc["componentType"])?, 5121 | 5123) || acc["normalized"] == true {
                return Err("Expected unsigned glTF joint indices.".into());
            }
            b.joints = reader
                .values::<4>(id, n)?
                .into_iter()
                .map(|row| row.map(|v| v as u16))
                .collect();
        }
        b.weights = reader.attr(a, if i == 0 { "WEIGHTS_0" } else { "WEIGHTS_1" }, n)?;
    }
    if a.get("JOINTS_2").is_some() {
        scene.warn("Preview uses the first eight joint influences per vertex.");
    }
    let targets = list(p, "targets")?;
    if targets.len() > MAX_MORPHS || n * targets.len() > MAX_MORPH_VERTICES {
        return Err("Morph target data is too large.".into());
    }
    let mut morphs = vec![];
    for target in targets {
        morphs.push(Morph {
            positions: reader.attr(target, "POSITION", n)?,
            normals: reader.attr(target, "NORMAL", n)?,
            tangents: reader.attr(target, "TANGENT", n)?,
        });
    }
    scene.part(Primitive {
        mesh,
        mode,
        positions,
        indices,
        colors,
        blend,
        morphs,
        normals: reader.attr(a, "NORMAL", n)?,
        tangents: reader.attr(a, "TANGENT", n)?,
        uv: reader.attr(a, "TEXCOORD_0", n)?,
        uv1: reader.attr(a, "TEXCOORD_1", n)?,
        ..Default::default()
    })
}

fn hierarchy(reader: &Reader<'_>, scene: &mut Scene) -> Result<Vec<bool>> {
    let root = reader.root;
    let nodes = list(root, "nodes")?;
    let meshes = list(root, "meshes")?;
    if nodes.len() > MAX_PARTS || meshes.len() > MAX_PARTS || list(root, "skins")?.len() > 1024 {
        return Err("glTF hierarchy exceeds preview limits.".into());
    }
    let rig = &mut scene.rig;
    if nodes.is_empty() {
        for (i, mesh) in meshes.iter().enumerate() {
            let count = morph_count(mesh)?;
            rig.nodes.push(Node {
                name: named(mesh, "Mesh", i),
                weights: default_weights(mesh, count)?,
                ..Default::default()
            });
        }
        return Ok(vec![true; meshes.len()]);
    }
    for (i, n) in nodes.iter().enumerate() {
        let transform = Transform {
            translation: vector(&n["translation"], [0.; 3])?,
            rotation: vector(&n["rotation"], [0., 0., 0., 1.])?,
            scale: vector(&n["scale"], [1.; 3])?,
        };
        let matrix = n.get("matrix").map(|v| vector(v, IDENTITY)).transpose()?;
        let weights = if let Some(id) = optional(&n["mesh"])? {
            let mesh = meshes.get(id).ok_or("Unknown glTF mesh.")?;
            let count = morph_count(mesh)?;
            default_weights(if n.get("weights").is_some() { n } else { mesh }, count)?
        } else {
            vec![]
        };
        rig.nodes.push(Node {
            name: named(n, "Node", i),
            parent: None,
            matrix,
            transform,
            weights,
        });
    }
    for (i, n) in nodes.iter().enumerate() {
        for child in list(n, "children")? {
            let node = rig
                .nodes
                .get_mut(number(child)?)
                .ok_or("Unknown glTF child node.")?;
            if node.parent.replace(i).is_some() {
                return Err("glTF node has more than one parent.".into());
            }
        }
    }
    let mut total = 0;
    for s in list(root, "skins")? {
        let keys = list(s, "joints")?;
        total += keys.len();
        if keys.is_empty() || total > 32768 {
            return Err("Invalid glTF skin size.".into());
        }
        let joints = keys.iter().map(number).collect::<Result<Vec<_>>>()?;
        if joints.iter().any(|&id| id >= nodes.len()) {
            return Err("Unknown glTF joint node.".into());
        }
        let inverse_bind = if let Some(id) = optional(&s["inverseBindMatrices"])? {
            reader.values::<16>(id, joints.len())?
        } else {
            vec![IDENTITY; joints.len()]
        };
        rig.skins.push(Skin {
            joints,
            inverse_bind,
            offset: 0,
        });
    }
    let scenes = list(root, "scenes")?;
    if scenes.is_empty() {
        return Ok(vec![true; nodes.len()]);
    }
    let current = scenes
        .get(optional(&root["scene"])?.unwrap_or(0))
        .ok_or("Invalid default glTF scene.")?;
    let mut active = vec![false; nodes.len()];
    let mut stack = list(current, "nodes")?
        .iter()
        .map(number)
        .collect::<Result<Vec<_>>>()?;
    while let Some(id) = stack.pop() {
        let node = active.get_mut(id).ok_or("Unknown glTF scene node.")?;
        if std::mem::replace(node, true) {
            return Err("Repeated or cyclic glTF scene node.".into());
        }
        for child in list(&nodes[id], "children")? {
            stack.push(number(child)?);
        }
    }
    Ok(active)
}

fn morph_count(mesh: &Value) -> Result<usize> {
    let Some(primitive) = list(mesh, "primitives")?.first() else {
        return Err("Empty glTF mesh.".into());
    };
    let count = list(primitive, "targets")?.len();
    if count > MAX_MORPHS {
        return Err(format!(
            "Preview supports at most {MAX_MORPHS} morph targets per primitive."
        ));
    }
    Ok(count)
}

fn default_weights(item: &Value, count: usize) -> Result<Vec<f32>> {
    let v = list(item, "weights")?;
    if v.is_empty() {
        return Ok(vec![0.; count]);
    }
    if v.len() != count {
        return Err("Invalid number of morph weights.".into());
    }
    v.iter().map(|n| scalar(n, 0.)).collect()
}

fn animations(reader: &Reader<'_>, scene: &mut Scene) -> Result<()> {
    let animations = list(reader.root, "animations")?;
    if animations.len() > 512 {
        return Err("Too many animation clips.".into());
    }
    let mut total = 0;
    let mut keys = 0;
    let mut channels = 0;
    for (i, a) in animations.iter().enumerate() {
        let mut clip = Clip {
            name: named(a, "Clip", i),
            duration: 0.,
            channels: vec![],
        };
        let mut used = HashSet::new();
        let samplers = list(a, "samplers")?;
        for c in list(a, "channels")? {
            let target = &c["target"];
            let Some(node) = optional(&target["node"])? else {
                continue;
            };
            let n = scene
                .rig
                .nodes
                .get(node)
                .ok_or("Invalid animation channel target.")?;
            let path = match target["path"].as_str() {
                Some("translation") => Path::Translation,
                Some("rotation") => Path::Rotation,
                Some("scale") => Path::Scale,
                Some("weights") => Path::Weights,
                _ => {
                    scene.warn("An animation channel targets an unsupported property.");
                    continue;
                }
            };
            if n.matrix.is_some() && path != Path::Weights {
                return Err("Animated TRS nodes cannot also have a matrix.".into());
            }
            if !used.insert((node, path)) {
                return Err("Duplicate animation channel.".into());
            }
            let s = samplers
                .get(number(&c["sampler"])?)
                .ok_or("Invalid glTF animation sampler.")?;
            let interpolation = match s["interpolation"].as_str().unwrap_or("LINEAR") {
                "LINEAR" => Interpolation::Linear,
                "STEP" => Interpolation::Step,
                "CUBICSPLINE" => Interpolation::Cubic,
                _ => return Err("Unsupported glTF interpolation.".into()),
            };
            let input = number(&s["input"])?;
            let output = number(&s["output"])?;
            let count = number(&reader.accessor(input)?["count"])?;
            let width = match path {
                Path::Weights => n.weights.len(),
                Path::Rotation => 4,
                _ => 3,
            };
            if width == 0 || count > 1_000_000 {
                return Err("Invalid animation length.".into());
            }
            let len = count
                * if interpolation == Interpolation::Cubic {
                    3
                } else {
                    1
                };
            keys += count;
            total += count + len * width;
            channels += 1;
            if total > 16_000_000 || keys > 4_000_000 || channels > 65_536 {
                return Err("Animation data exceeds the preview budget.".into());
            }
            let times = reader
                .values::<1>(input, count)?
                .into_iter()
                .map(|[t]| t)
                .collect::<Vec<_>>();
            let values = match path {
                Path::Rotation => reader.values::<4>(output, len)?.into_flattened(),
                Path::Weights => reader.values::<1>(output, len * width)?.into_flattened(),
                _ => reader.values::<3>(output, len)?.into_flattened(),
            };
            clip.duration = clip.duration.max(times.last().copied().unwrap_or_default());
            clip.channels.push(Channel {
                node,
                path,
                interpolation,
                times,
                values,
            });
        }
        if !clip.channels.is_empty() {
            scene.rig.clips.push(clip);
        }
    }
    Ok(())
}

// EXT_mesh_gpu_instancing uses node-local TRS values. Consecutive child
// matrices share the parent animation and all primitives in the mesh.
fn batches(
    reader: &Reader<'_>,
    scene: &mut Scene,
    node: usize,
    skin: Option<usize>,
) -> Result<Vec<Range<usize>>> {
    let Some(ext) = reader.root["nodes"][node]["extensions"].get("EXT_mesh_gpu_instancing") else {
        return Ok(std::iter::once(node..node + 1).collect());
    };
    if skin.is_some() {
        return Err("Export skinned GPU instances as separate glTF mesh nodes.".into());
    }
    let attrs = &ext["attributes"];
    let fields = attrs
        .as_object()
        .filter(|v| !v.is_empty())
        .ok_or("Missing glTF instance attributes.")?;
    let mut count = 0;
    for (name, id) in fields {
        let accessor = reader.accessor(number(id)?)?;
        let len = number(&accessor["count"])?;
        if len == 0 || len > MAX_PARTS - scene.rig.nodes.len() || (count != 0 && count != len) {
            return Err("Invalid glTF instance count.".into());
        }
        count = len;
        let ty = number(&accessor["componentType"])?;
        let valid = match name.as_str() {
            "TRANSLATION" | "SCALE" => ty == 5126,
            "ROTATION" => {
                ty == 5126 || (matches!(ty, 5120 | 5122) && accessor["normalized"] == true)
            }
            _ => {
                scene.warn("Custom per-instance attributes are omitted.");
                true
            }
        };
        if !valid {
            return Err("Invalid glTF instance transform type.".into());
        }
    }
    let positions = reader.attr::<3>(attrs, "TRANSLATION", count)?;
    let rotations = reader.attr::<4>(attrs, "ROTATION", count)?;
    let scales = reader.attr::<3>(attrs, "SCALE", count)?;
    // Reflections reverse triangle winding. Split them into a second pass so
    // single-sided surfaces still use the correct front face in both groups.
    let mut groups = Vec::new();
    for mirrored in [false, true] {
        let start = scene.rig.nodes.len();
        for i in 0..count {
            let scale = scales.get(i).copied().unwrap_or([1.; 3]);
            if (scale[0] * scale[1] * scale[2] < 0.) != mirrored {
                continue;
            }
            let transform = Transform {
                translation: positions.get(i).copied().unwrap_or([0.; 3]),
                rotation: rotations.get(i).copied().unwrap_or([0., 0., 0., 1.]),
                scale,
            };
            scene.rig.nodes.push(Node {
                parent: Some(node),
                matrix: Some(transform.matrix()),
                ..Default::default()
            });
        }
        if start < scene.rig.nodes.len() {
            groups.push(start..scene.rig.nodes.len());
        }
    }
    Ok(groups)
}

pub(super) fn parse(source: &mut Source, bytes: &[u8], scene: &mut Scene) -> Result<()> {
    let (json, bin) = chunks(bytes)?;
    let root = document(json)?;
    if root["asset"]["version"] != "2.0" {
        return Err("Only glTF 2.0 assets are supported.".into());
    }
    for ext in list(&root, "extensionsRequired")? {
        match ext.as_str().unwrap_or_default() {
            "KHR_materials_unlit"
            | "KHR_materials_emissive_strength"
            | "KHR_texture_transform"
            | "KHR_mesh_quantization"
            | "EXT_mesh_gpu_instancing"
            | "EXT_texture_webp" => {}
            "KHR_draco_mesh_compression"
            | "EXT_meshopt_compression"
            | "KHR_meshopt_compression" => return Err(
                "Compressed glTF geometry needs a decoder. Export with Draco and Meshopt disabled."
                    .into(),
            ),
            name => scene.warn(format!("Preview may omit {}.", label(name))),
        }
    }
    scene.metres_per_unit = Some(1.);
    scene.up_axis = Some("Y");
    let reader = Reader::load(source, &root, bin)?;
    let active = hierarchy(&reader, scene)?;
    animations(&reader, scene)?;
    materials(source, &reader, scene)?;
    let nodes = list(&root, "nodes")?;
    let meshes = list(&root, "meshes")?;
    let mut cache = HashMap::new();
    for (i, visible) in active.into_iter().enumerate() {
        if !visible {
            continue;
        }
        let (mesh, skin) = if nodes.is_empty() {
            (i, None)
        } else {
            let Some(index) = optional(&nodes[i]["mesh"])? else {
                continue;
            };
            (index, optional(&nodes[i]["skin"])?)
        };
        let m = meshes.get(mesh).ok_or("Bad glTF mesh.")?;
        let groups = batches(&reader, scene, i, skin)?;
        for (j, p) in list(m, "primitives")?.iter().enumerate() {
            source.check()?;
            let geometry = match cache.get(&(mesh, j)) {
                Some(&g) => g,
                None => {
                    let g = primitive(&reader, mesh, p, scene)?;
                    cache.insert((mesh, j), g);
                    g
                }
            };
            let instance = Instance {
                geometry,
                node: i,
                material: optional(&p["material"])?,
                skin,
            };
            for group in &groups {
                scene.batch(instance, group.clone())?;
            }
        }
    }
    Ok(())
}
