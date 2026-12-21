//! FBX 7.x static meshes. Binary records use absolute end offsets and
//! switch from 32 to 64 bits at version 7500. Arrays may use system zlib.
//! ASCII and binary readers share the same bounded scene conversion.
use super::math::{multiply, Mat4, Transform, Vec3, IDENTITY};
use super::mesh::polygon;
use super::rig::Node;
use super::scene::{
    label, rgba, Instance, Map, Material, Primitive, Scene, MAX_INDICES, MAX_PARTS, MAX_VERTICES,
};
use super::source::{Resource, Source, MIB};
use super::Result;
use std::collections::HashMap;

const SIGNATURE: &[u8] = b"Kaydara FBX Binary  \0\x1a\0";
const MAX_DEPTH: usize = 48;

#[derive(Default)]
struct Limits {
    nodes: usize,
    values: usize,
    arrays: usize,
    raw: usize,
}

impl Limits {
    fn record(&mut self, depth: usize) -> Result<()> {
        self.nodes += 1;
        if depth > MAX_DEPTH || self.nodes > 300_000 {
            return Err("FBX hierarchy is too deep or large.".into());
        }
        Ok(())
    }
    fn array(&mut self, n: usize) -> Result<()> {
        if n > MAX_INDICES * 4 || self.arrays + n > 40_000_000 {
            return Err("FBX arrays exceed the preview budget.".into());
        }
        self.arrays += n;
        Ok(())
    }
}

enum Field {
    Int(i64),
    Float(f64),
    Text(String),
    Bytes(Vec<u8>),
}
impl Field {
    fn num(&self) -> Option<f64> {
        match self {
            Self::Int(i) => Some(*i as f64),
            Self::Float(f) => Some(*f),
            _ => None,
        }
    }
    fn text(&self) -> Option<&str> {
        match self {
            Self::Text(v) => Some(v),
            _ => None,
        }
    }
}

#[derive(Default)]
struct Element {
    name: String,
    props: Vec<Field>,
    data: Vec<f64>,
    children: Vec<Element>,
}
impl Element {
    fn child(&self, name: &str) -> Option<&Element> {
        self.children.iter().find(|e| e.name == name)
    }
    fn text(&self, i: usize) -> &str {
        self.props.get(i).and_then(Field::text).unwrap_or_default()
    }
    fn id(&self, i: usize) -> Option<i64> {
        match self.props.get(i) {
            Some(Field::Int(v)) => Some(*v),
            _ => None,
        }
    }
    fn string(&self, name: &str) -> &str {
        self.child(name).map_or("", |v| v.text(0))
    }
    fn array(&self, name: &str) -> &[f64] {
        self.child(name)
            .map_or(&[], |e| e.child("a").unwrap_or(e).data.as_slice())
    }
    fn property(&self, name: &str) -> Option<&[Field]> {
        let props = self
            .child("Properties70")
            .or_else(|| self.child("Properties60"))?;
        let row = props.children.iter().find(|v| v.text(0) == name)?;
        row.props
            .get(if props.name == "Properties70" { 4 } else { 3 }..)
    }
    fn scalar(&self, name: &str, default: f32) -> f32 {
        self.property(name)
            .and_then(|v| v.first())
            .and_then(Field::num)
            .map_or(default, |x| x as f32)
    }
    fn vec3(&self, name: &str, default: Vec3) -> Vec3 {
        if let Some(fields) = self.property(name).filter(|v| v.len() >= 3) {
            return std::array::from_fn(|i| fields[i].num().map_or(default[i], |v| v as f32));
        }
        default
    }
    fn display_name(&self) -> String {
        let value = self.text(1).split('\0').next().unwrap_or("");
        label(value.rsplit("::").next().unwrap_or(value))
    }
    fn push(&mut self, field: Field, limits: &mut Limits) -> Result<()> {
        limits.values += 1;
        if limits.values > 1_000_000 || self.props.len() >= 2048 {
            return Err("Too many FBX fields.".into());
        }
        self.props.push(field);
        Ok(())
    }
}

fn array_name(name: &str) -> bool {
    matches!(
        name,
        "Vertices"
            | "PolygonVertexIndex"
            | "Normals"
            | "NormalsIndex"
            | "NormalIndex"
            | "UV"
            | "UVIndex"
            | "Colors"
            | "ColorIndex"
            | "ColorsIndex"
            | "Materials"
    )
}

#[cfg(unix)]
fn decompress(data: &[u8], size: usize) -> Result<Vec<u8>> {
    use std::ffi::c_ulong;
    #[link(name = "z")]
    extern "C" {
        fn uncompress(dst: *mut u8, len: *mut c_ulong, src: *const u8, n: c_ulong) -> i32;
    }
    let mut out = vec![0u8; size];
    let mut len = size as c_ulong;
    // SAFETY: separate Rust allocations, exact destination capacity, no
    // retained pointers. Allocation is bounded before entering the decoder.
    let result = unsafe {
        uncompress(
            out.as_mut_ptr(),
            &mut len,
            data.as_ptr(),
            data.len() as c_ulong,
        )
    };
    if result != 0 || len as usize != size {
        return Err("Invalid compressed FBX array.".into());
    }
    Ok(out)
}
#[cfg(not(unix))]
fn decompress(_: &[u8], _: usize) -> Result<Vec<u8>> {
    Err("This platform requires uncompressed FBX arrays.".into())
}

struct Binary<'a> {
    bytes: &'a [u8],
    pos: usize,
    wide: bool,
    limits: Limits,
}

impl<'a> Binary<'a> {
    fn take(&mut self, len: usize) -> Result<&'a [u8]> {
        let end = self.pos.checked_add(len).ok_or("FBX size overflow.")?;
        let bytes = self.bytes.get(self.pos..end).ok_or("Truncated FBX file.")?;
        self.pos = end;
        Ok(bytes)
    }
    fn read<const N: usize>(&mut self) -> Result<[u8; N]> {
        self.take(N)?
            .try_into()
            .map_err(|_| "Truncated FBX value.".into())
    }
    fn uint(&mut self) -> Result<usize> {
        Ok(u32::from_le_bytes(self.read()?) as usize)
    }
    fn offset(&mut self) -> Result<usize> {
        if self.wide {
            usize::try_from(u64::from_le_bytes(self.read()?))
                .map_err(|_| "Invalid FBX offset.".into())
        } else {
            self.uint()
        }
    }
    fn array(&mut self, e: &mut Element, kind: u8) -> Result<()> {
        let n = self.uint()?;
        let encoding = self.uint()?;
        let len = self.uint()?;
        let raw = self.take(len)?;
        if !array_name(&e.name) {
            return Ok(());
        }
        self.limits.array(n)?;
        let size = match kind {
            b'd' | b'l' => 8,
            b'i' | b'f' => 4,
            _ => 1,
        };
        let decoded;
        let data = match encoding {
            0 if len == n * size => raw,
            1 => {
                decoded = decompress(raw, n * size)?;
                &decoded
            }
            _ => return Err("Unknown or truncated FBX array encoding.".into()),
        };
        e.data.reserve_exact(n);
        for b in data.chunks_exact(size) {
            let v = match kind {
                b'd' => f64::from_le_bytes(b.try_into().map_err(|_| "Invalid FBX double.")?),
                b'f' => f32::from_le_bytes(b.try_into().map_err(|_| "Invalid FBX float.")?) as f64,
                b'i' => {
                    i32::from_le_bytes(b.try_into().map_err(|_| "Invalid FBX integer.")?) as f64
                }
                b'l' => {
                    i64::from_le_bytes(b.try_into().map_err(|_| "Invalid FBX integer.")?) as f64
                }
                _ => b[0] as f64,
            };
            if !v.is_finite() {
                return Err("Non-finite FBX value.".into());
            }
            e.data.push(v);
        }
        Ok(())
    }
    fn record(&mut self, depth: usize, limit: usize) -> Result<Option<Element>> {
        let end = self.offset()?;
        let count = self.offset()?;
        let span = self.offset()?;
        let n = self.take(1)?[0] as usize;
        if end == 0 && count == 0 && span == 0 && n == 0 {
            return Ok(None);
        }
        self.limits.record(depth)?;
        let name = String::from_utf8_lossy(self.take(n)?).into_owned();
        if end > limit || end < self.pos || span > end - self.pos || count > 2048 {
            return Err("Invalid FBX record bounds.".into());
        }
        let mut e = Element {
            name,
            ..Default::default()
        };
        if depth == 0
            && !matches!(
                e.name.as_str(),
                "Objects" | "Connections" | "GlobalSettings" | "Creator" | "FBXHeaderExtension"
            )
        {
            self.pos = end;
            return Ok(Some(e));
        }
        let props_end = self.pos + span;
        for _ in 0..count {
            let code = self.take(1)?[0];
            let field = match code {
                b'Y' => Field::Int(i16::from_le_bytes(self.read()?) as i64),
                b'C' | b'B' => Field::Int(self.take(1)?[0] as i64),
                b'I' => Field::Int(i32::from_le_bytes(self.read()?) as i64),
                b'L' => Field::Int(i64::from_le_bytes(self.read()?)),
                b'F' => Field::Float(f32::from_le_bytes(self.read()?) as f64),
                b'D' => Field::Float(f64::from_le_bytes(self.read()?)),
                b'S' | b'R' => {
                    let len = self.uint()?;
                    let raw = self.take(len)?;
                    if code == b'S' {
                        if len > 1024 * 1024 {
                            return Err("FBX string too long.".into());
                        }
                        Field::Text(String::from_utf8_lossy(raw).into_owned())
                    } else if e.name == "Content"
                        && len <= 64 * MIB
                        && self.limits.raw + len <= 128 * MIB
                    {
                        self.limits.raw += len;
                        Field::Bytes(raw.to_vec())
                    } else {
                        continue;
                    }
                }
                b'd' | b'f' | b'i' | b'l' | b'b' | b'c' => {
                    self.array(&mut e, code)?;
                    continue;
                }
                _ => return Err("Unsupported binary FBX field.".into()),
            };
            e.push(field, &mut self.limits)?;
        }
        if self.pos != props_end {
            return Err("FBX property block has the wrong length.".into());
        }
        while self.pos < end {
            match self.record(depth + 1, end)? {
                Some(child) => e.children.push(child),
                None => break,
            }
        }
        if self.pos != end {
            return Err("Invalid FBX child offset.".into());
        }
        Ok(Some(e))
    }
}

fn binary(bytes: &[u8]) -> Result<Element> {
    let mut reader = Binary {
        bytes,
        pos: SIGNATURE.len(),
        wide: false,
        limits: Limits::default(),
    };
    let version = reader.uint()?;
    if !(7000..8000).contains(&version) {
        return Err("Export an FBX 7.x file or a glTF model.".into());
    }
    reader.wide = version >= 7500;
    let mut root = Element::default();
    while reader.pos < bytes.len() {
        let Some(child) = reader.record(0, bytes.len())? else {
            break;
        };
        root.children.push(child);
    }
    Ok(root)
}

struct Ascii<'a> {
    input: &'a str,
    limits: Limits,
}

impl<'a> Ascii<'a> {
    fn skip(&mut self, newlines: bool) {
        loop {
            self.input = self.input.trim_start_matches(|c: char| {
                c == ' ' || c == '\t' || c == '\r' || (newlines && c == '\n')
            });
            if !self.input.starts_with(';') {
                break;
            }
            self.input = self.input.find('\n').map_or("", |i| &self.input[i..]);
        }
    }
    fn consume(&mut self, c: char) -> bool {
        if let Some(after) = self.input.strip_prefix(c) {
            self.input = after;
            true
        } else {
            false
        }
    }
    fn word(&mut self) -> Result<(&'a str, bool)> {
        if self.consume('"') {
            let i = self.input.find('"').ok_or("Incomplete FBX string.")?;
            let word = &self.input[..i];
            self.input = &self.input[i + 1..];
            return Ok((word, true));
        }
        let n = self
            .input
            .find(|c: char| c.is_ascii_whitespace() || matches!(c, ',' | ':' | '{' | '}' | ';'))
            .unwrap_or(self.input.len());
        if n == 0 {
            return Err("Unexpected ASCII FBX token.".into());
        }
        let (word, rest) = self.input.split_at(n);
        self.input = rest;
        Ok((word, false))
    }

    fn children(&mut self, parent: &mut Element, depth: usize) -> Result<()> {
        loop {
            self.skip(true);
            if self.input.is_empty() {
                if depth != 0 {
                    return Err("Truncated FBX group.".into());
                }
                return Ok(());
            }
            if self.consume('}') {
                if depth == 0 {
                    return Err("Unexpected FBX closing brace.".into());
                }
                return Ok(());
            }
            self.limits.record(depth)?;
            let name = self.word()?.0;
            self.skip(false);
            if !self.consume(':') {
                return Err("Expected FBX element name.".into());
            }
            let mut element = Element {
                name: label(name),
                ..Default::default()
            };
            let array = name == "a" || array_name(name);
            loop {
                self.skip(false);
                if self.input.is_empty() || self.input.starts_with('}') {
                    break;
                }
                if self.consume('{') {
                    self.children(&mut element, depth + 1)?;
                    break;
                }
                if self.consume('\n') {
                    self.skip(true);
                    if self.consume('{') {
                        self.children(&mut element, depth + 1)?;
                    }
                    break;
                }
                if self.consume(',') {
                    self.skip(true);
                    continue;
                }
                let (v, quoted) = self.word()?;
                if !quoted && v.starts_with('*') {
                    continue;
                }
                if array && !quoted {
                    if name != "a" || array_name(&parent.name) {
                        self.limits.array(1)?;
                        let x = v
                            .parse::<f64>()
                            .ok()
                            .filter(|n| n.is_finite())
                            .ok_or("Invalid ASCII FBX number.")?;
                        element.data.push(x);
                    }
                } else {
                    let field = if quoted {
                        Field::Text(v.to_owned())
                    } else if let Ok(i) = v.parse() {
                        Field::Int(i)
                    } else if let Ok(n) = v.parse() {
                        Field::Float(n)
                    } else {
                        Field::Text(v.to_owned())
                    };
                    element.push(field, &mut self.limits)?;
                }
                self.skip(false);
                if !self.input.starts_with([',', '{', '}', '\n', ';']) && !self.input.is_empty() {
                    // A second record on the same line starts with its name.
                    if self.input.as_bytes()[0].is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            parent.children.push(element);
        }
    }
}

fn ascii(bytes: &[u8]) -> Result<Element> {
    let input = std::str::from_utf8(bytes)
        .map_err(|_| "Unrecognized FBX encoding.")?
        .trim_start_matches('\u{feff}');
    let mut parser = Ascii {
        input,
        limits: Limits::default(),
    };
    let mut root = Element::default();
    parser.children(&mut root, 0)?;
    Ok(root)
}

fn translation(v: Vec3) -> Mat4 {
    Transform {
        translation: v,
        ..Default::default()
    }
    .matrix()
}
fn scale(v: Vec3) -> Mat4 {
    Transform {
        scale: v,
        ..Default::default()
    }
    .matrix()
}
fn neg(v: Vec3) -> Vec3 {
    v.map(|x| -x)
}

fn rotation(v: Vec3, order: usize, invert: bool) -> Mat4 {
    let axes = [
        [0, 1, 2],
        [0, 2, 1],
        [1, 2, 0],
        [1, 0, 2],
        [2, 0, 1],
        [2, 1, 0],
    ];
    let mut out = IDENTITY;
    for &axis in axes.get(order).unwrap_or(&axes[0]) {
        let mut q = [0.; 4];
        let angle = v[axis].to_radians() * if invert { -0.5 } else { 0.5 };
        q[axis] = angle.sin();
        q[3] = angle.cos();
        let m = Transform {
            rotation: q,
            ..Default::default()
        }
        .matrix();
        out = if invert {
            multiply(&out, &m)
        } else {
            multiply(&m, &out)
        };
    }
    out
}

fn transform(model: &Element, geometric: bool) -> Mat4 {
    let get = |key| model.vec3(key, [0.; 3]);
    let order = model.scalar("RotationOrder", 0.) as usize;
    if geometric {
        return multiply(
            &translation(get("GeometricTranslation")),
            &multiply(
                &rotation(get("GeometricRotation"), order, false),
                &scale(model.vec3("GeometricScaling", [1.; 3])),
            ),
        );
    }
    let rp = get("RotationPivot");
    let sp = get("ScalingPivot");
    [
        translation(get("Lcl Translation")),
        translation(get("RotationOffset")),
        translation(rp),
        rotation(get("PreRotation"), 0, false),
        rotation(get("Lcl Rotation"), order, false),
        rotation(get("PostRotation"), 0, true),
        translation(neg(rp)),
        translation(get("ScalingOffset")),
        translation(sp),
        scale(model.vec3("Lcl Scaling", [1.; 3])),
        translation(neg(sp)),
    ]
    .iter()
    .fold(IDENTITY, |p, m| multiply(&p, m))
}

fn index(x: f64) -> Result<usize> {
    if x < 0. || x > u32::MAX as f64 || x.fract() != 0. {
        return Err("Invalid FBX layer index.".into());
    }
    Ok(x as usize)
}

struct Layer<'a> {
    mapping: &'a str,
    data: &'a [f64],
    lookup: &'a [f64],
}

impl<'a> Layer<'a> {
    fn read(g: &'a Element, kind: &str, key: &str, indices: &[&str]) -> Option<Self> {
        let l = g.child(kind)?;
        let data = l.array(key);
        if data.is_empty() {
            return None;
        }
        let lookup = indices
            .iter()
            .map(|name| l.array(name))
            .find(|v| !v.is_empty())
            .unwrap_or_default();
        Some(Self {
            mapping: l.string("MappingInformationType"),
            data,
            lookup,
        })
    }
    fn at(&self, p: usize, corner: usize, face: usize) -> Result<usize> {
        let slot = match self.mapping {
            "ByVertice" | "ByVertex" | "ByControlPoint" => p,
            "ByPolygonVertex" | "" => corner,
            "AllSame" => 0,
            "ByPolygon" => face,
            _ => return Err("Unsupported FBX layer mapping.".into()),
        };
        if self.lookup.is_empty() {
            Ok(slot)
        } else {
            index(
                *self
                    .lookup
                    .get(slot)
                    .ok_or("Truncated FBX attribute lookup.")?,
            )
        }
    }
    fn value<const N: usize>(&self, i: usize) -> Result<[f32; N]> {
        let at = i.checked_mul(N).ok_or("Bad FBX attribute offset.")?;
        let row = self
            .data
            .get(at..)
            .and_then(|v| v.get(..N))
            .ok_or("Truncated FBX attribute.")?;
        Ok(std::array::from_fn(|j| row[j] as f32))
    }
}

fn geometry(scene: &mut Scene, g: &Element, mesh: usize) -> Result<Vec<(usize, usize)>> {
    let positions = g.array("Vertices");
    let polygons = g.array("PolygonVertexIndex");
    if !positions.len().is_multiple_of(3)
        || positions.len() / 3 > MAX_VERTICES
        || polygons.len() > MAX_INDICES
    {
        return Err("Invalid or oversized FBX geometry.".into());
    }
    let normals = Layer::read(
        g,
        "LayerElementNormal",
        "Normals",
        &["NormalsIndex", "NormalIndex"],
    );
    let uv = Layer::read(g, "LayerElementUV", "UV", &["UVIndex"]);
    let colors = Layer::read(
        g,
        "LayerElementColor",
        "Colors",
        &["ColorIndex", "ColorsIndex"],
    );
    let material = Layer::read(g, "LayerElementMaterial", "Materials", &[]);
    // Blender commonly emits direct, per-corner normals. Group by actual
    // attribute values so identical normals don't turn a smooth indexed
    // mesh into three unique vertices for every triangle.
    type Corner = (u32, [u32; 3], [u32; 2], [u8; 4]);
    #[derive(Default)]
    struct Group {
        part: Primitive,
        verts: HashMap<Corner, u32>,
    }
    let mut groups = std::collections::BTreeMap::new();
    let mut slot = 0;
    let mut face = 0;
    let mut ids = Vec::new();
    let mut vertex_count = 0;
    let mut elements = 0;
    for (corner, &v) in polygons.iter().enumerate() {
        let point = index(if v < 0. { -v - 1. } else { v })?;
        if point >= positions.len() / 3 {
            return Err("FBX vertex index out of bounds.".into());
        }
        if ids.is_empty() {
            if let Some(mat) = &material {
                let key = mat.at(point, corner, face)?;
                slot = index(mat.data.get(key).copied().unwrap_or_default().max(0.))?;
                if slot >= super::scene::MAX_MATERIALS {
                    return Err("Invalid FBX material slot.".into());
                }
            }
        }
        let Group { part, verts } = groups.entry(slot).or_insert_with(Group::default);
        part.mesh = mesh;
        let normal = normals
            .as_ref()
            .map(|l| l.value::<3>(l.at(point, corner, face)?))
            .transpose()?;
        let tex = uv
            .as_ref()
            .map(|l| l.value::<2>(l.at(point, corner, face)?))
            .transpose()?;
        let color = colors
            .as_ref()
            .map(|l| l.value::<4>(l.at(point, corner, face)?))
            .transpose()?
            .map(rgba);
        let bits = |v: f32| if v == 0. { 0 } else { v.to_bits() };
        let key = (
            point as u32,
            normal.unwrap_or_default().map(bits),
            tex.unwrap_or_default().map(bits),
            color.unwrap_or_default(),
        );
        let id = if let Some(&known) = verts.get(&key) {
            known
        } else {
            vertex_count += 1;
            if vertex_count > MAX_VERTICES {
                return Err("Too many FBX vertex splits.".into());
            }
            let i = part.positions.len() as u32;
            part.positions
                .push(std::array::from_fn(|k| positions[point * 3 + k] as f32));
            if let Some(n) = normal {
                part.normals.push(n);
            }
            if let Some([u, v]) = tex {
                part.uv.push([u, 1. - v]);
            }
            if let Some(c) = color {
                part.colors.push(c);
            }
            verts.insert(key, i);
            i
        };
        ids.push(id);
        if ids.len() > 65536 {
            return Err("FBX polygon too large.".into());
        }
        if v < 0. {
            let start = part.indices.len();
            polygon(&part.positions, &ids, &mut part.indices)?;
            elements += part.indices.len() - start;
            if elements > MAX_INDICES {
                return Err("Too many FBX triangles.".into());
            }
            ids.clear();
            face += 1;
        }
    }
    if !ids.is_empty() {
        return Err("Unterminated FBX polygon.".into());
    }
    let mut parts = Vec::with_capacity(groups.len());
    for (slot, group) in groups {
        parts.push((scene.part(group.part)?, slot));
    }
    Ok(parts)
}

type Links<'a> = HashMap<i64, Vec<(i64, &'a str)>>;
fn images(
    source: &mut Source,
    scene: &mut Scene,
    objects: &[Element],
    links: &Links<'_>,
) -> Result<HashMap<i64, usize>> {
    let videos: HashMap<_, _> = objects
        .iter()
        .filter(|v| v.name == "Video")
        .filter_map(|v| Some((v.id(0)?, v)))
        .collect();
    let mut out = HashMap::new();
    for t in objects.iter().filter(|v| v.name == "Texture") {
        let Some(id) = t.id(0) else {
            continue;
        };
        let video = links
            .get(&id)
            .into_iter()
            .flatten()
            .find_map(|(id, _)| videos.get(id).copied());
        let content = video
            .and_then(|v| v.child("Content"))
            .and_then(|v| v.props.first());
        let image = match content {
            Some(Field::Bytes(bytes)) if !bytes.is_empty() => Some(bytes.clone()),
            Some(Field::Text(data)) if !data.is_empty() && data.len() < 86 * MIB => {
                use base64::{engine::general_purpose::STANDARD, Engine};
                STANDARD.decode(data).ok()
            }
            _ => {
                let name = [
                    t.string("RelativeFilename"),
                    t.string("RelativeFileName"),
                    video.map_or("", |v| v.string("RelativeFilename")),
                    t.string("FileName"),
                ]
                .into_iter()
                .find(|s| !s.is_empty());
                name.and_then(|n| {
                    source
                        .companion(&source.path.clone(), n, Resource::Texture)
                        .ok()
                        .map(|(_, b)| b)
                })
            }
        };
        if let Some(index) = image.and_then(|v| scene.texture(v, &t.display_name())) {
            out.insert(id, index);
        } else {
            scene.warn(
                "An FBX texture is unavailable. Use embedded or relative PNG, JPEG or WebP images.",
            );
        }
        source.check()?;
    }
    Ok(out)
}

pub(super) fn parse(source: &mut Source, bytes: &[u8], scene: &mut Scene) -> Result<()> {
    let root = if bytes.starts_with(SIGNATURE) {
        binary(bytes)?
    } else {
        ascii(bytes)?
    };
    let objects = &root
        .child("Objects")
        .ok_or("Missing FBX objects.")?
        .children;
    if let Some(settings) = root.child("GlobalSettings") {
        let scale = settings.scalar("UnitScaleFactor", 1.) * 0.01;
        if scale.is_finite() && scale > 0. {
            scene.metres_per_unit = Some(scale);
        }
        scene.up_axis = Some(match settings.scalar("UpAxis", 1.) as i32 {
            0 => "X",
            2 => "Z",
            _ => "Y",
        });
    }
    let mut links = Links::new();
    let mut parents = HashMap::new();
    if let Some(c) = root.child("Connections") {
        for row in &c.children {
            if let (Some(a), Some(b)) = (row.id(1), row.id(2)) {
                links.entry(b).or_default().push((a, row.text(3)));
                parents.entry(a).or_insert_with(Vec::new).push(b);
            }
        }
    }
    let images = images(source, scene, objects, &links)?;
    let blender = root.string("Creator").contains("Blender")
        || root
            .child("FBXHeaderExtension")
            .is_some_and(|e| e.string("Creator").contains("Blender"));
    let mut materials = HashMap::new();
    let mut models = HashMap::new();
    let mut transforms = HashMap::new();
    scene.rig.nodes.push(Node::default());
    for object in objects {
        let Some(id) = object.id(0) else {
            continue;
        };
        match object.name.as_str() {
            "Material" => {
                let rgb = object.vec3("DiffuseColor", [0.8; 3]);
                // Blender stores Principled BSDF values in legacy Phong
                // properties. Its linked maps contain the original values.
                let (roughness, metallic) = if blender {
                    let shine = object.scalar("ShininessExponent", object.scalar("Shininess", 25.));
                    (
                        1. - shine.clamp(0., 100.).sqrt() / 10.,
                        object.scalar("ReflectionFactor", 0.),
                    )
                } else {
                    (0.55, 0.)
                };
                let strength = object.scalar("EmissiveFactor", 1.);
                let alpha = object
                    .scalar("Opacity", 1. - object.scalar("TransparencyFactor", 0.))
                    .clamp(0., 1.);
                let mut m = Material {
                    name: object.display_name(),
                    color: [rgb[0], rgb[1], rgb[2], alpha],
                    blend: alpha < 1.,
                    emissive: object.vec3("EmissiveColor", [0.; 3]).map(|v| v * strength),
                    roughness: object.scalar("Roughness", roughness),
                    metallic: object.scalar("Metalness", object.scalar("Metallic", metallic)),
                    ..Default::default()
                };
                for (child, usage) in links.get(&id).into_iter().flatten() {
                    if let Some(&texture) = images.get(child) {
                        let map = Some(Map::new(texture));
                        match *usage {
                            "DiffuseColor" | "Diffuse" | "BaseColor" => {
                                m.base = map;
                                if blender {
                                    m.color[..3].fill(1.);
                                }
                            }
                            "NormalMap" => m.normal = map,
                            "EmissiveColor" => {
                                m.emission = map;
                                if blender || m.emissive == [0.; 3] {
                                    m.emissive = [strength; 3];
                                }
                            }
                            "AmbientOcclusion" => m.ao = map,
                            "Roughness" => m.roughness_map = map,
                            "Metalness" | "Metallic" => m.metallic_map = map,
                            "Shininess" | "ShininessExponent" if blender => m.roughness_map = map,
                            "ReflectionFactor" if blender => m.metallic_map = map,
                            "Opacity" => m.opacity_map = map,
                            "TransparencyFactor" if blender => m.opacity_map = map,
                            _ => {}
                        }
                    }
                }
                if m.opacity_map.is_some() {
                    m.blend = true;
                    if blender {
                        m.color[3] = 1.;
                    }
                }
                materials.insert(id, scene.material(m)?);
            }
            "Model" => {
                if scene.rig.nodes.len() >= MAX_PARTS {
                    return Err("Too many FBX models.".into());
                }
                models.insert(id, scene.rig.nodes.len());
                scene.rig.nodes.push(Node {
                    name: object.display_name(),
                    matrix: Some(transform(object, false)),
                    ..Default::default()
                });
                transforms.insert(id, transform(object, true));
            }
            "AnimationStack" | "Deformer" => scene
                .warn("FBX displays the static mesh. Export glTF for rig and animation playback."),
            _ => {}
        }
    }
    for (id, &node) in &models {
        scene.rig.nodes[node].parent = parents
            .get(id)
            .into_iter()
            .flatten()
            .find_map(|p| models.get(p).copied());
    }
    let mut rendered = HashMap::new();
    for (mesh, g) in objects
        .iter()
        .filter(|e| e.name == "Geometry" && e.text(2) == "Mesh")
        .enumerate()
    {
        source.check()?;
        let parts = geometry(scene, g, mesh)?;
        let mut attached = false;
        for parent in g
            .id(0)
            .and_then(|id| parents.get(&id))
            .into_iter()
            .flatten()
        {
            let Some(&model) = models.get(parent) else {
                continue;
            };
            attached = true;
            let node = *rendered.entry(*parent).or_insert_with(|| {
                let Some(&matrix) = transforms.get(parent).filter(|m| **m != IDENTITY) else {
                    return model;
                };
                let index = scene.rig.nodes.len();
                scene.rig.nodes.push(Node {
                    matrix: Some(matrix),
                    parent: Some(model),
                    ..Default::default()
                });
                index
            });
            let slots: Vec<_> = links
                .get(parent)
                .into_iter()
                .flatten()
                .filter_map(|(id, _)| materials.get(id).copied())
                .collect();
            for &(geometry, slot) in &parts {
                scene.instance(Instance {
                    geometry,
                    node,
                    material: slots.get(slot).copied(),
                    skin: None,
                })?;
            }
        }
        if !attached {
            for &(geometry, _) in &parts {
                scene.instance(Instance {
                    geometry,
                    node: 0,
                    material: None,
                    skin: None,
                })?;
            }
        }
    }
    Ok(())
}
