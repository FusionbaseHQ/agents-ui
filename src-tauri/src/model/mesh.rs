//! Polygon triangulation, Wavefront OBJ/MTL, STL and OFF.
use super::math::{cross, sub, Vec3};
use super::scene::{label, rgba, Map, Material, Mode, Primitive, Scene, MAX_INDICES, MAX_VERTICES};
use super::source::{Resource, Source};
use super::Result;
use std::collections::HashMap;

fn text(bytes: &[u8]) -> Result<&str> {
    std::str::from_utf8(bytes)
        .map(|s| s.trim_start_matches('\u{feff}'))
        .map_err(|_| "Expected a text mesh.".into())
}
fn lines(data: &str) -> impl Iterator<Item = &str> {
    data.lines()
        .map(|line| line.split('#').next().unwrap_or("").trim())
        .filter(|s| !s.is_empty())
}
fn split(line: &str) -> (&str, &str) {
    line.split_once(char::is_whitespace)
        .map(|(k, v)| (k, v.trim()))
        .unwrap_or((line, ""))
}
fn float(s: &str) -> Result<f32> {
    s.parse::<f32>()
        .ok()
        .filter(|v| v.is_finite())
        .ok_or_else(|| "Invalid mesh number.".into())
}
fn count(s: Option<&str>) -> Result<usize> {
    s.and_then(|s| s.parse::<usize>().ok())
        .ok_or_else(|| "Invalid mesh count or index.".into())
}
fn read_vec<'a, const N: usize>(w: &mut impl Iterator<Item = &'a str>) -> Result<[f32; N]> {
    let mut result = [0.; N];
    for x in &mut result {
        *x = float(w.next().ok_or("Truncated mesh coordinates.")?)?;
    }
    Ok(result)
}

pub(super) fn polygon(points: &[Vec3], mut ids: &[u32], output: &mut Vec<u32>) -> Result<()> {
    while ids.len() > 3 && ids.first() == ids.last() {
        ids = &ids[..ids.len() - 1];
    }
    if ids.len() < 3 || ids.len() > 65536 || ids.iter().any(|&i| i as usize >= points.len()) {
        return Err("Invalid polygon indices.".into());
    }
    if output.len() + (ids.len() - 2) * 3 > MAX_INDICES {
        return Err("Too many faces.".into());
    }
    if ids.len() == 3 {
        output.extend_from_slice(ids);
        return Ok(());
    }
    let pt = |id: u32| points[id as usize];
    let origin = pt(ids[0]);
    let mut normal = [0.; 3];
    for pair in ids[1..].windows(2) {
        let n = cross(sub(pt(pair[0]), origin), sub(pt(pair[1]), origin));
        for i in 0..3 {
            normal[i] += n[i];
        }
    }
    let axis = (0..3)
        .max_by(|&a, &b| normal[a].abs().total_cmp(&normal[b].abs()))
        .unwrap_or(0);
    let winding = normal[axis].signum();
    let turn = |a, b, c| cross(sub(pt(b), pt(a)), sub(pt(c), pt(a)))[axis] * winding;
    let convex = (0..ids.len())
        .all(|i| turn(ids[i], ids[(i + 1) % ids.len()], ids[(i + 2) % ids.len()]) >= 0.);
    if convex {
        for pair in ids[1..].windows(2) {
            output.extend([ids[0], pair[0], pair[1]]);
        }
        return Ok(());
    }
    // Project on the dominant plane. Bound ear clipping on adversarial n-gons.
    if ids.len() > 256 {
        return Err("Triangulate large concave polygons before import.".into());
    }
    let mut poly = ids.to_vec();
    while poly.len() > 3 {
        let n = poly.len();
        let mut ear = None;
        for i in 0..n {
            let (a, b, c) = (poly[(i + n - 1) % n], poly[i], poly[(i + 1) % n]);
            if turn(a, b, c) <= 0. {
                continue;
            }
            if poly.iter().any(|&q| {
                q != a
                    && q != b
                    && q != c
                    && turn(a, b, q) >= 0.
                    && turn(b, c, q) >= 0.
                    && turn(c, a, q) >= 0.
            }) {
                continue;
            }
            output.extend([a, b, c]);
            ear = Some(i);
            break;
        }
        let Some(i) = ear else {
            // Discard a redundant collinear corner. Crossing edges are invalid.
            if let Some(i) =
                (0..n).find(|&i| turn(poly[(i + n - 1) % n], poly[i], poly[(i + 1) % n]) == 0.)
            {
                poly.remove(i);
                continue;
            }
            return Err("Cannot triangulate a self-intersecting face.".into());
        };
        poly.remove(i);
    }
    output.extend_from_slice(&poly);
    Ok(())
}

pub(super) fn stl(bytes: &[u8], scene: &mut Scene) -> Result<()> {
    let mut p = Primitive::default();
    let declared = bytes
        .get(80..84)
        .and_then(|b| b.try_into().ok())
        .map(u32::from_le_bytes)
        .unwrap_or(0) as usize;
    let size = 84 + declared * 50;
    let binary = size == bytes.len()
        || !bytes
            .iter()
            .take(80)
            .skip_while(|b| b.is_ascii_whitespace())
            .take(5)
            .copied()
            .eq(b"solid".iter().copied())
        || bytes.iter().take(256).any(|&v| v == 0);
    if binary {
        if declared == 0 || size > bytes.len() || declared > MAX_VERTICES / 3 {
            return Err("Truncated or oversized binary STL.".into());
        }
        let v = |data: &[u8]| {
            std::array::from_fn(|i| {
                let at = i * 4;
                f32::from_le_bytes([data[at], data[at + 1], data[at + 2], data[at + 3]])
            })
        };
        p.positions.reserve_exact(declared * 3);
        p.normals.reserve_exact(declared * 3);
        for triangle in bytes[84..size].chunks_exact(50) {
            let face = v(triangle);
            for offset in [12, 24, 36] {
                p.positions.push(v(&triangle[offset..]));
                p.normals.push(face);
            }
        }
        if size != bytes.len() {
            scene.warn("Ignored bytes after binary STL data.");
        }
    } else {
        let mut normal = None;
        let mut vertices = 0;
        for line in lines(text(bytes)?) {
            let mut w = line.split_ascii_whitespace();
            match w.next() {
                Some("facet") if normal.is_none() && w.next() == Some("normal") => {
                    normal = Some(read_vec(&mut w)?);
                    vertices = 0;
                }
                Some("vertex") => {
                    if p.positions.len() >= MAX_VERTICES || vertices == 3 {
                        return Err("Invalid STL vertex count.".into());
                    }
                    p.positions.push(read_vec(&mut w)?);
                    p.normals.push(normal.ok_or("STL vertex outside a facet.")?);
                    vertices += 1;
                }
                Some("endfacet") if vertices == 3 && normal.is_some() => normal = None,
                Some("solid" | "endsolid" | "outer" | "endloop") => {}
                _ => return Err("Invalid ASCII STL facet.".into()),
            }
        }
        if normal.is_some() {
            return Err("Incomplete ASCII STL.".into());
        }
    }
    p.indices = (0..p.positions.len() as u32).collect();
    scene.add_static(p, None)
}

pub(super) fn off(bytes: &[u8], scene: &mut Scene) -> Result<()> {
    let mut input = lines(text(bytes)?);
    let (kind, mut header) = split(input.next().ok_or("Missing OFF header.")?);
    if !matches!(kind, "OFF" | "COFF" | "NOFF" | "CNOFF" | "STOFF") {
        return Err("Unsupported OFF header.".into());
    }
    if header.is_empty() {
        header = input.next().ok_or("Missing OFF counts.")?;
    }
    let mut counts = header.split_ascii_whitespace();
    let n = count(counts.next())?;
    let faces = count(counts.next())?;
    if n > MAX_VERTICES || faces > MAX_INDICES / 3 {
        return Err("OFF asset exceeds preview budget.".into());
    }
    let mut p = Primitive::default();
    for _ in 0..n {
        let mut w = input
            .next()
            .ok_or("Truncated OFF vertices.")?
            .split_ascii_whitespace();
        p.positions.push(read_vec(&mut w)?);
        if kind.contains('N') {
            p.normals.push(read_vec(&mut w)?);
        }
        if kind.starts_with('C') {
            let [r, g, b] = read_vec(&mut w)?;
            let scale = if r.max(g).max(b) > 1. { 255. } else { 1. };
            let a = w.next().map(float).transpose()?.unwrap_or(scale);
            p.colors
                .push(rgba([r / scale, g / scale, b / scale, a / scale]));
        }
        if kind == "STOFF" {
            let [u, v] = read_vec(&mut w)?;
            p.uv.push([u, 1. - v]);
        }
    }
    for _ in 0..faces {
        let mut w = input
            .next()
            .ok_or("Truncated OFF faces.")?
            .split_ascii_whitespace();
        let k = count(w.next())?;
        if k > 65536 {
            return Err("OFF polygon too large.".into());
        }
        let mut face = Vec::with_capacity(k);
        for _ in 0..k {
            face.push(u32::try_from(count(w.next())?).map_err(|_| "Bad OFF index.")?);
        }
        polygon(&p.positions, &face, &mut p.indices)?;
    }
    if faces == 0 {
        p.mode = Mode::Points;
        p.indices = (0..n as u32).collect();
    }
    scene.add_static(p, None)
}

fn mtl(
    source: &mut Source,
    scene: &mut Scene,
    file: &str,
    materials: &mut HashMap<String, usize>,
) -> Result<()> {
    let (path, bytes) = source.companion(&source.path.clone(), file, Resource::Material)?;
    let mut id = None;
    let mut textures = HashMap::new();
    for line in lines(text(&bytes)?) {
        let (key, value) = split(line);
        if key == "newmtl" {
            let name = label(value);
            let index = scene.material(Material {
                name: name.clone(),
                color: [1.; 4],
                ..Default::default()
            })?;
            materials.insert(name, index);
            id = Some(index);
            continue;
        }
        let Some(index) = id else {
            continue;
        };
        let m = &mut scene.materials[index];
        match key {
            "Kd" => {
                m.color[..3].copy_from_slice(&read_vec::<3>(&mut value.split_ascii_whitespace())?)
            }
            "Ke" => m.emissive = read_vec(&mut value.split_ascii_whitespace())?,
            "d" | "Tr" => {
                let opacity = float(value)?;
                m.color[3] = if key == "d" { opacity } else { 1. - opacity };
                m.blend = m.color[3] < 1. || m.opacity_map.is_some();
            }
            "Ns" => m.roughness = (2. / (float(value)?.max(0.) + 2.)).sqrt(),
            "Pr" => m.roughness = float(value)?,
            "Pm" => m.metallic = float(value)?,
            "map_Kd" | "map_Ke" | "map_Pr" | "map_Pm" | "map_d" | "map_AO" | "norm" => {
                let name = if value.starts_with('-') {
                    value.split_ascii_whitespace().next_back().unwrap_or("")
                } else {
                    value
                }
                .trim_matches('"');
                let texture = if let Some(&v) = textures.get(name) {
                    v
                } else {
                    let v = source
                        .companion(&path, name, Resource::Texture)
                        .ok()
                        .and_then(|(_, b)| scene.texture(b, name));
                    if v.is_none() {
                        scene.warn(format!("Could not load {}.", label(name)));
                    }
                    textures.insert(name, v);
                    v
                };
                let mat = &mut scene.materials[index];
                let map = texture.map(Map::new);
                match key {
                    "map_Kd" => mat.base = map,
                    "map_Ke" => {
                        if map.is_some() && mat.emissive == [0.; 3] {
                            mat.emissive = [1.; 3];
                        }
                        mat.emission = map;
                    }
                    "map_Pr" => mat.roughness_map = map,
                    "map_Pm" => mat.metallic_map = map,
                    "map_AO" => mat.ao = map,
                    "map_d" => {
                        mat.blend = mat.color[3] < 1. || map.is_some();
                        mat.opacity_map = map;
                    }
                    _ => mat.normal = map,
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn obj_index(value: &str, total: usize) -> Result<usize> {
    let i = value
        .parse::<i64>()
        .map_err(|_| "Missing OBJ vertex index.")?;
    let index = if i < 0 { total as i64 + i } else { i - 1 };
    if index < 0 || index as usize >= total {
        return Err("OBJ index outside its source array.".into());
    }
    Ok(index as usize)
}

// Blender and conversion tools can switch material for every polygon.
// Batch by material within each object, retaining first-use order, and
// share only corners that agree in position, UV, normal and smoothing.
#[derive(Default)]
struct ObjBatch {
    part: Primitive,
    material: Option<usize>,
    corners: HashMap<([u32; 3], u64), u32>,
}

#[derive(Default)]
struct ObjMesh {
    batches: Vec<ObjBatch>,
    lookup: HashMap<(Option<usize>, Mode), usize>,
    index: usize,
}

impl ObjMesh {
    fn batch(&mut self, material: Option<usize>, mode: Mode) -> &mut ObjBatch {
        let id = *self.lookup.entry((material, mode)).or_insert_with(|| {
            let id = self.batches.len();
            self.batches.push(ObjBatch {
                part: Primitive {
                    mode,
                    mesh: self.index,
                    ..Default::default()
                },
                material,
                ..Default::default()
            });
            id
        });
        &mut self.batches[id]
    }

    fn finish(&mut self, scene: &mut Scene) -> Result<()> {
        if !self.batches.is_empty() {
            for batch in self.batches.drain(..) {
                scene.add_static(batch.part, batch.material)?;
            }
            self.lookup.clear();
            self.index += 1;
        }
        Ok(())
    }
}

pub(super) fn obj(source: &mut Source, bytes: &[u8], scene: &mut Scene) -> Result<()> {
    let mut positions = vec![];
    let mut normals = vec![];
    let mut uv = vec![];
    let mut colors = vec![];
    let mut materials = HashMap::new();
    let mut material = None;
    let mut mesh = ObjMesh::default();
    let mut total_vertices = 0;
    let mut total_indices = 0;
    let mut faces = 0usize;
    let mut smoothing = Some(0u32);
    let mut face = Vec::new();
    let mut has_color = false;
    for (row, line) in lines(text(bytes)?).enumerate() {
        if row % 4096 == 0 {
            source.check()?;
        }
        let (key, value) = split(line);
        let mut words = value.split_ascii_whitespace();
        match key {
            "v" => {
                if positions.len() >= MAX_VERTICES {
                    return Err("OBJ has too many vertices.".into());
                }
                positions.push(read_vec::<3>(&mut words)?);
                if let (Some(r), Some(g), Some(b)) = (words.next(), words.next(), words.next()) {
                    has_color = true;
                    let rgb = [float(r)?, float(g)?, float(b)?];
                    let scale = if rgb.iter().any(|&v| v > 1.) {
                        255.
                    } else {
                        1.
                    };
                    colors.push(rgba([rgb[0] / scale, rgb[1] / scale, rgb[2] / scale, 1.]));
                } else {
                    colors.push([255; 4]);
                }
            }
            "vn" => {
                if normals.len() >= MAX_VERTICES {
                    return Err("OBJ has too many normals.".into());
                }
                normals.push(read_vec::<3>(&mut words)?);
            }
            "vt" => {
                if uv.len() >= MAX_VERTICES {
                    return Err("OBJ has too many UVs.".into());
                }
                let u = float(words.next().ok_or("Missing UV.")?)?;
                let v = words.next().map(float).transpose()?.unwrap_or(0.);
                uv.push([u, 1. - v]);
            }
            "mtllib" => {
                if mtl(source, scene, value.trim_matches('"'), &mut materials).is_err() {
                    scene.warn(format!(
                        "Material library {} could not be fully loaded.",
                        label(value)
                    ));
                }
            }
            "o" | "g" => mesh.finish(scene)?,
            "usemtl" => {
                let name = label(value);
                material = materials.get(&name).copied();
                if material.is_none() {
                    let id = scene.material(Material {
                        name: name.clone(),
                        ..Default::default()
                    })?;
                    scene.warn(format!("Missing material {name}."));
                    materials.insert(name, id);
                    material = Some(id);
                }
            }
            "s" => {
                smoothing = match value {
                    "off" | "0" => None,
                    "on" => Some(1),
                    _ => value.parse().ok(),
                };
            }
            "f" | "l" | "p" => {
                let mode = match key {
                    "l" => Mode::Lines,
                    "p" => Mode::Points,
                    _ => Mode::Triangles,
                };
                let ObjBatch { part, corners, .. } = mesh.batch(material, mode);
                faces += 1;
                face.clear();
                for token in words {
                    if face.len() >= 65536 {
                        return Err("OBJ polygon is too large.".into());
                    }
                    let mut idx = token.split('/');
                    let p = obj_index(idx.next().unwrap_or(""), positions.len())?;
                    let t = idx
                        .next()
                        .filter(|v| !v.is_empty())
                        .map(|v| obj_index(v, uv.len()))
                        .transpose()?;
                    let normal = idx
                        .next()
                        .filter(|v| !v.is_empty())
                        .map(|v| obj_index(v, normals.len()))
                        .transpose()?;
                    if idx.next().is_some() {
                        return Err("Invalid OBJ vertex reference.".into());
                    }
                    let smooth = if normal.is_none() && mode == Mode::Triangles {
                        smoothing.map_or((1u64 << 32) + faces as u64, u64::from)
                    } else {
                        0
                    };
                    let fields = [
                        p as u32,
                        t.map_or(u32::MAX, |v| v as u32),
                        normal.map_or(u32::MAX, |v| v as u32),
                    ];
                    let index = *corners.entry((fields, smooth)).or_insert_with(|| {
                        let index = part.positions.len() as u32;
                        total_vertices += 1;
                        part.positions.push(positions[p]);
                        if has_color {
                            part.colors.resize(index as usize, [255; 4]);
                            part.colors.push(colors[p]);
                        }
                        if normal.is_some() || !part.normals.is_empty() {
                            part.normals.resize(index as usize, [0.; 3]);
                            part.normals
                                .push(normal.map(|n| normals[n]).unwrap_or_default());
                        }
                        part.missing_uv |= t.is_none();
                        if t.is_some() || !part.uv.is_empty() {
                            part.uv.resize(index as usize, [0.; 2]);
                            part.uv.push(t.map(|n| uv[n]).unwrap_or_default());
                        }
                        index
                    });
                    if total_vertices > MAX_VERTICES {
                        return Err("OBJ has too many vertex splits.".into());
                    }
                    face.push(index);
                }
                let before = part.indices.len();
                match mode {
                    Mode::Triangles => polygon(&part.positions, &face, &mut part.indices)?,
                    Mode::Lines => part.indices.extend(face.windows(2).flatten().copied()),
                    Mode::Points => part.indices.extend_from_slice(&face),
                }
                total_indices += part.indices.len() - before;
                if total_indices > MAX_INDICES {
                    return Err("Too many OBJ indices.".into());
                }
            }
            _ => {}
        }
    }
    mesh.finish(scene)?;
    if faces == 0 && !positions.is_empty() {
        let n = positions.len();
        if normals.len() != n {
            normals.clear();
        }
        if uv.len() != n {
            uv.clear();
        }
        if !has_color {
            colors.clear();
        }
        scene.add_static(
            Primitive {
                positions,
                normals,
                uv,
                colors,
                indices: (0..n as u32).collect(),
                mode: Mode::Points,
                ..Default::default()
            },
            material,
        )?;
    }
    Ok(())
}
