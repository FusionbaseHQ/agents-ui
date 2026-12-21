//! Property-driven PLY import. Models from scanning tools often carry only
//! points and colours or additional properties we need to skip byte-exactly.
use super::mesh::polygon;
use super::scene::{Map, Material, Mode, Primitive, Scene, MAX_INDICES, MAX_VERTICES};
use super::source::{Resource, Source};
use super::Result;
use std::collections::HashMap;

#[derive(Clone, Copy)]
enum Scalar {
    I8,
    U8,
    I16,
    U16,
    I32,
    U32,
    F32,
    F64,
}
impl Scalar {
    fn parse(name: &str) -> Result<Self> {
        Ok(match name {
            "char" | "int8" => Self::I8,
            "uchar" | "uint8" => Self::U8,
            "short" | "int16" => Self::I16,
            "ushort" | "uint16" => Self::U16,
            "int" | "int32" => Self::I32,
            "uint" | "uint32" => Self::U32,
            "float" | "float32" => Self::F32,
            "double" | "float64" => Self::F64,
            _ => return Err("Unknown PLY property type.".into()),
        })
    }
}

enum Stream<'a> {
    Text(std::str::SplitAsciiWhitespace<'a>),
    Bytes(&'a [u8], bool),
}

impl Stream<'_> {
    fn number(&mut self, ty: Scalar) -> Result<f64> {
        let v = match self {
            Self::Text(data) => data
                .next()
                .and_then(|w| w.parse::<f64>().ok())
                .ok_or("Malformed PLY data.")?,
            Self::Bytes(data, big) => {
                macro_rules! read {
                    ($t:ty) => {{
                        let (value, rest) = data
                            .split_at_checked(size_of::<$t>())
                            .ok_or("Truncated binary PLY.")?;
                        *data = rest;
                        let raw = value.try_into().map_err(|_| "Invalid PLY property.")?;
                        if *big {
                            <$t>::from_be_bytes(raw) as f64
                        } else {
                            <$t>::from_le_bytes(raw) as f64
                        }
                    }};
                }
                match ty {
                    Scalar::I8 => read!(i8),
                    Scalar::U8 => read!(u8),
                    Scalar::I16 => read!(i16),
                    Scalar::U16 => read!(u16),
                    Scalar::I32 => read!(i32),
                    Scalar::U32 => read!(u32),
                    Scalar::F32 => read!(f32),
                    Scalar::F64 => read!(f64),
                }
            }
        };
        if !v.is_finite() || v.abs() > f32::MAX as f64 {
            return Err("Invalid PLY number.".into());
        }
        Ok(v)
    }
    fn count(&mut self, ty: Scalar, limit: usize) -> Result<usize> {
        let v = self.number(ty)?;
        if v < 0. || v.fract() != 0. || v > limit as f64 {
            return Err("Invalid PLY list count or vertex index.".into());
        }
        Ok(v as usize)
    }
}

struct Property<'a> {
    name: &'a str,
    ty: Scalar,
    count: Option<Scalar>,
}
struct Element<'a> {
    name: &'a str,
    count: usize,
    props: Vec<Property<'a>>,
}

pub(super) fn parse(source: &mut Source, bytes: &[u8], scene: &mut Scene) -> Result<()> {
    let mut pos = 0;
    let mut format = None;
    let mut elements: Vec<Element<'_>> = vec![];
    let mut texture = None;
    let mut rows = 0;
    loop {
        let line_end = bytes[pos..]
            .iter()
            .take(16384)
            .position(|&b| b == b'\n')
            .ok_or("Unterminated PLY header.")?
            + pos;
        if line_end > 256 * 1024 {
            return Err("PLY header is too large.".into());
        }
        let line = std::str::from_utf8(&bytes[pos..line_end])
            .map_err(|_| "Invalid PLY header.")?
            .trim();
        if pos == 0 && line != "ply" {
            return Err("Missing PLY signature.".into());
        }
        pos = line_end + 1;
        let words: Vec<_> = line.split_ascii_whitespace().collect();
        match words.as_slice() {
            ["format", v, "1.0"] => format = Some(*v),
            ["comment", "TextureFile", rest @ ..] => texture = Some(rest.join(" ")),
            ["element", name, n] => {
                let count = n.parse::<usize>().map_err(|_| "Invalid PLY count.")?;
                if count > MAX_INDICES
                    || (count > MAX_VERTICES && *name == "vertex")
                    || elements.len() >= 256
                {
                    return Err("Too many PLY elements.".into());
                }
                rows += count;
                if rows > MAX_INDICES {
                    return Err("PLY exceeds preview budget.".into());
                }
                elements.push(Element {
                    name,
                    count,
                    props: vec![],
                });
            }
            ["property", ..] => {
                let el = elements.last_mut().ok_or("PLY property before element.")?;
                if el.props.len() >= 512 {
                    return Err("Too many PLY properties.".into());
                }
                el.props.push(match words.as_slice() {
                    ["property", ty, name] => Property {
                        name,
                        ty: Scalar::parse(ty)?,
                        count: None,
                    },
                    ["property", "list", count, ty, name] => Property {
                        name,
                        ty: Scalar::parse(ty)?,
                        count: Some(Scalar::parse(count)?),
                    },
                    _ => return Err("Invalid PLY property.".into()),
                });
            }
            ["end_header"] => break,
            _ => {}
        }
    }
    let body = &bytes[pos..];
    let mut stream = match format {
        Some("ascii") => Stream::Text(
            std::str::from_utf8(body)
                .map_err(|_| "Invalid PLY text.")?
                .split_ascii_whitespace(),
        ),
        Some("binary_little_endian") => Stream::Bytes(body, false),
        Some("binary_big_endian") => Stream::Bytes(body, true),
        _ => return Err("Unknown PLY encoding.".into()),
    };
    let mut p = Primitive::default();
    let mut face = Vec::new();
    let mut face_uv = Vec::new();
    let mut base_vertices = 0;
    let mut vertex_uv = false;
    let mut assigned = Vec::new();
    let mut seams = HashMap::new();
    for element in elements {
        let vertex = element.name == "vertex";
        let is_face = element.name == "face";
        let has = |names: &[&str]| {
            names.iter().all(|&name| {
                element
                    .props
                    .iter()
                    .any(|prop| prop.name == name && prop.count.is_none())
            })
        };
        if vertex && (!has(&["x", "y", "z"]) || base_vertices != 0) {
            return Err("Expected one PLY vertex element with x, y, z.".into());
        }
        let normals = has(&["nx", "ny", "nz"]);
        let colors = has(&["red", "green", "blue"])
            || has(&["r", "g", "b"])
            || has(&["diffuse_red", "diffuse_green", "diffuse_blue"]);
        let splat = has(&["f_dc_0", "f_dc_1", "f_dc_2"]);
        let uv = has(&["s", "t"]) || has(&["u", "v"]) || has(&["texture_u", "texture_v"]);
        if vertex {
            base_vertices = element.count;
            vertex_uv = uv;
            if splat {
                scene.warn("Gaussian splat data shown as points with base colours.");
            }
        }
        if is_face
            && (base_vertices == 0
                || !element.props.iter().any(|p| {
                    matches!(p.name, "vertex_indices" | "vertex_index") && p.count.is_some()
                }))
        {
            return Err("Expected PLY vertex indices after the vertex data.".into());
        }
        for row in 0..element.count {
            if row % 4096 == 0 {
                source.check()?;
            }
            let mut xyz = [0.; 3];
            let mut normal = [0.; 3];
            let mut tex = [0.; 2];
            let mut color = [255u8; 4];
            face.clear();
            face_uv.clear();
            for prop in &element.props {
                if let Some(ty) = prop.count {
                    let n = stream.count(ty, 131072)?;
                    for _ in 0..n {
                        if is_face && matches!(prop.name, "vertex_indices" | "vertex_index") {
                            face.push(stream.count(prop.ty, base_vertices - 1)? as u32);
                        } else {
                            let f = stream.number(prop.ty)?;
                            if is_face && prop.name == "texcoord" {
                                face_uv.push(f as f32);
                            }
                        }
                    }
                } else {
                    let x = stream.number(prop.ty)? as f32;
                    if !vertex {
                        continue;
                    }
                    let c = match prop.ty {
                        Scalar::F32 | Scalar::F64 => {
                            if x <= 1. {
                                x * 255.
                            } else {
                                x
                            }
                        }
                        Scalar::U16 => x / 257.,
                        _ => x,
                    }
                    .round()
                    .clamp(0., 255.) as u8;
                    match prop.name {
                        "x" => xyz[0] = x,
                        "y" => xyz[1] = x,
                        "z" => xyz[2] = x,
                        "nx" => normal[0] = x,
                        "ny" => normal[1] = x,
                        "nz" => normal[2] = x,
                        "red" | "r" | "diffuse_red" => color[0] = c,
                        "green" | "g" | "diffuse_green" => color[1] = c,
                        "blue" | "b" | "diffuse_blue" => color[2] = c,
                        "alpha" | "a" => color[3] = c,
                        "f_dc_0" | "f_dc_1" | "f_dc_2" if !colors => {
                            color[(prop.name.as_bytes()[5] - b'0') as usize] =
                                ((0.5 + 0.2820948 * x) * 255.).round().clamp(0., 255.) as u8;
                        }
                        "u" | "s" | "texture_u" => tex[0] = x,
                        "v" | "t" | "texture_v" => tex[1] = 1. - x,
                        _ => {}
                    }
                }
            }
            if vertex {
                p.positions.push(xyz);
                if colors || splat {
                    p.colors.push(color);
                }
                if normals {
                    p.normals.push(normal);
                }
                if uv {
                    p.uv.push(tex);
                }
            }
            if is_face {
                if !face_uv.is_empty() {
                    if face_uv.len() != 2 * face.len() {
                        return Err("Invalid PLY face UVs.".into());
                    }
                    // Reuse a vertex when the adjacent face shares this UV.
                    // Only a new seam needs another GPU vertex.
                    if assigned.is_empty() {
                        assigned.resize(base_vertices, vertex_uv);
                        p.uv.resize(base_vertices, [0.; 2]);
                    }
                    for (i, key) in face.iter_mut().enumerate() {
                        let k = *key as usize;
                        let coord = [face_uv[i * 2], 1. - face_uv[i * 2 + 1]];
                        if !assigned[k] {
                            assigned[k] = true;
                            p.uv[k] = coord;
                            continue;
                        }
                        if p.uv[k] == coord {
                            continue;
                        }
                        let seam = (*key, coord.map(f32::to_bits));
                        if let Some(&v) = seams.get(&seam) {
                            *key = v;
                            continue;
                        }
                        if p.positions.len() >= MAX_VERTICES {
                            return Err("Too many PLY texture seams.".into());
                        }
                        *key = p.positions.len() as u32;
                        seams.insert(seam, *key);
                        p.positions.push(p.positions[k]);
                        if !p.colors.is_empty() {
                            p.colors.push(p.colors[k]);
                        }
                        if !p.normals.is_empty() {
                            p.normals.push(p.normals[k]);
                        }
                        p.uv.push(coord);
                    }
                } else if !vertex_uv {
                    p.missing_uv = true;
                }
                polygon(&p.positions, &face, &mut p.indices)?;
            }
        }
    }
    if p.indices.is_empty() {
        p.mode = Mode::Points;
        p.indices = (0..base_vertices as u32).collect();
    }
    let mut material = None;
    if let Some(name) = texture {
        let image = source
            .companion(&source.path.clone(), &name, Resource::Texture)
            .ok()
            .and_then(|(_, b)| scene.texture(b, &name));
        if let Some(image) = image {
            material = Some(scene.material(Material {
                base: Some(Map::new(image)),
                color: [1.; 4],
                ..Default::default()
            })?);
        } else {
            scene.warn("Could not load the PLY texture.");
        }
    }
    scene.add_static(p, material)
}
