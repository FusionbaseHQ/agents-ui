use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
        let path = std::env::temp_dir().join(format!(
            "agents-model-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(fs::canonicalize(path).unwrap())
    }
    fn put(&self, name: &str, bytes: impl AsRef<[u8]>) {
        let file = self.0.join(name);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, bytes).unwrap();
    }
    fn source(&self, name: &str) -> Source {
        Source::new(
            self.0.to_str().unwrap(),
            self.0.join(name).to_str().unwrap(),
            None,
            Arc::default(),
        )
        .unwrap()
    }
    fn model(&self, name: &str, bytes: impl AsRef<[u8]>) -> Result<(Vec<u8>, Rig)> {
        self.put(name, bytes);
        import(self.source(name))
    }
    fn info(&self, name: &str, bytes: impl AsRef<[u8]>) -> Value {
        directory(&self.model(name, bytes).unwrap().0)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn directory(packet: &[u8]) -> Value {
    assert_eq!(&packet[..4], b"A3D1");
    let offset = u32::from_le_bytes(packet[4..8].try_into().unwrap()) as usize;
    let info: Value = serde_json::from_slice(&packet[offset..]).unwrap();
    for g in info["geometry"].as_array().unwrap() {
        for key in ["position", "normal", "indices", "uv", "color"] {
            if let Some(v) = g[key].as_u64() {
                assert!(v % 4 == 0 && v < offset as u64);
            }
        }
    }
    info
}

fn floats(v: &[f32]) -> Vec<u8> {
    v.iter().flat_map(|x| x.to_le_bytes()).collect()
}
fn data_uri(data: &[u8]) -> String {
    format!(
        "data:application/octet-stream;base64,{}",
        STANDARD.encode(data)
    )
}

// Called before the file browser test deliberately interrupts its SSH master.
// The only writes are inside the disposable test container.
#[cfg(target_family = "unix")]
pub(crate) fn remote_assets(target: &str, home: &str) {
    let setup = crate::ssh_fs::run_ssh_mutation_script(
        target,
        r#"set -e
mkdir -p "$1/models"
cd "$1/models"
printf 'newmtl Amber\nKd 1 0.6 0.2\n' > "coat.mtl"
printf 'mtllib coat.mtl\nusemtl Amber\nv 0 0 0\nv 1 0 0\nv 0 2 0\nf 1 2 3\n' > "test mesh.obj"
ln -s "test mesh.obj" link.obj
dd if=/dev/zero of=large.bin bs=65536 count=128 2>/dev/null
printf '\001\000\377' >> large.bin
"#,
        &[home.to_string()],
        "create model fixtures",
    )
    .unwrap();
    assert!(setup.status.success());
    let root = format!("{home}/models");
    let source = |file: &str| {
        Source::new(
            &root,
            &format!("{root}/{file}"),
            Some(target.to_owned()),
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap()
    };
    let (data, _) = import(source("test mesh.obj")).unwrap();
    let info = directory(&data);
    assert_eq!(info["budget"]["triangles"], 1);
    assert_eq!(info["materials"][0]["name"], "Amber");
    assert!(source("link.obj").main_file().is_err());
    let binary = source("large.bin").main_file().unwrap();
    assert_eq!(&binary[8 * source::MIB..], &[1, 0, 255]);
}
fn glb(doc: &Value, bin: &[u8]) -> Vec<u8> {
    let mut json = serde_json::to_vec(doc).unwrap();
    while json.len() % 4 != 0 {
        json.push(b' ');
    }
    let mut data = bin.to_vec();
    while data.len() % 4 != 0 {
        data.push(0);
    }
    let size = (28 + json.len() + data.len()) as u32;
    [
        b"glTF\x02\0\0\0".as_slice(),
        &size.to_le_bytes(),
        &(json.len() as u32).to_le_bytes(),
        b"JSON",
        &json,
        &(data.len() as u32).to_le_bytes(),
        b"BIN\0",
        &data,
    ]
    .concat()
}

fn animated() -> (Value, Vec<u8>) {
    let mut buffer = vec![];
    let mut views = vec![];
    let mut accessors = vec![];
    let mut add = |data: Vec<u8>, ty: &str, component: u32, n: usize| {
        views.push(json!({"buffer":0,"byteOffset":buffer.len(),"byteLength":data.len()}));
        buffer.extend(data);
        accessors.push(
            json!({"bufferView":views.len()-1,"count":n,"type":ty,"componentType":component}),
        );
    };
    add(
        floats(&[-1., 0., 0., 1., 0., 0., 0., 2., 0.]),
        "VEC3",
        5126,
        3,
    );
    add(vec![0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0], "VEC4", 5121, 3);
    add(
        floats(&[1., 0., 0., 0., 1., 0., 0., 0., 1., 0., 0., 0.]),
        "VEC4",
        5126,
        3,
    );
    let mut inv = math::IDENTITY;
    inv[13] = -1.;
    add(floats(&[math::IDENTITY, inv].concat()), "MAT4", 5126, 2);
    add(floats(&[0., 2.]), "SCALAR", 5126, 2);
    add(floats(&[0., 1., 0., 2., 1., 0.]), "VEC3", 5126, 2);
    add(floats(&[0., 0., 0., 1., 0., 0., 1., 0.]), "VEC4", 5126, 2);
    add(
        floats(&[0., 0., 0., 0., 0., 0., 0., 0., 1.]),
        "VEC3",
        5126,
        3,
    );
    add(floats(&[0., 1.]), "SCALAR", 5126, 2);
    let doc = json!({
        "asset":{"version":"2.0"},"buffers":[{"byteLength":buffer.len()}],"bufferViews":views,"accessors":accessors,
        "nodes":[{"name":"Root","children":[1]},{"name":"Tip","translation":[0,1,0]},
            {"name":"Flag","mesh":0,"skin":0,"translation":[50,0,0]}],
        "skins":[{"joints":[0,1],"inverseBindMatrices":3}],"scenes":[{"nodes":[0,2]}],"scene":0,
        "meshes":[{"primitives":[{"attributes":{"POSITION":0,"JOINTS_0":1,"WEIGHTS_0":2},"targets":[{"POSITION":7}]}]}],
        "animations":[{"name":"Wave","samplers":[{"input":4,"output":5},{"input":4,"output":6},{"input":4,"output":8}],
          "channels":[{"sampler":0,"target":{"node":1,"path":"translation"}},{"sampler":1,"target":{"node":0,"path":"rotation"}},
               {"sampler":2,"target":{"node":2,"path":"weights"}}]}]
    });
    (doc, buffer)
}

#[test]
fn world_space_skin_morph_and_quaternion_interpolation() {
    let f = Fixture::new();
    let (doc, bin) = animated();
    let (packet, rig) = f.model("wave.glb", glb(&doc, &bin)).unwrap();
    let info = directory(&packet);
    assert_eq!(
        info["joints"][1],
        json!({"node":1,"parent":0,"depth":1,"name":"Tip"})
    );
    assert_eq!(info["clips"], json!([{"name":"Wave","duration":2.0}]));
    assert_eq!(info["draws"][0]["palette"], 3);
    assert_eq!(info["budget"]["min"], json!([-1.0, 0.0, 0.0]));
    assert_eq!(info["budget"]["max"], json!([1.0, 2.0, 0.0]));
    let pose = rig.pose(Some(0), 1.).unwrap();
    let tip = math::point(&pose.matrices[4], [0., 2., 0.]);
    assert!((tip[0] + 2.).abs() < 1e-5 && (tip[1] - 1.).abs() < 1e-5);
    assert_eq!(pose.weights, vec![0.5]);
    // At 1 s the animated tip is outside the static box. Both the single
    // frame and the stable playback framing must contain it, morph included.
    let bounds = pose.bounds.unwrap().packed();
    assert!((bounds[0] + 2.).abs() < 1e-5 && (bounds[5] - 0.5).abs() < 1e-5);
    let clip_box = &info["clipBounds"][0];
    assert!(clip_box[0].as_f64().unwrap() < -1.99);
    assert_eq!(clip_box[5], 1.);
    assert_eq!(
        pose.to_bytes().len(),
        pose.matrices.len() * 64 + (pose.weights.len() + 6) * 4
    );
    assert_eq!(rig.pose(Some(0), 7.).unwrap().weights, vec![1.]);
    assert!(rig.pose(Some(10), 0.).is_err());
    assert!(rig.pose(Some(0), f32::NAN).is_err());
}

#[tokio::test]
async fn model_handles_keep_only_live_animations_and_release_on_close() {
    let f = Fixture::new();
    let (doc, bin) = animated();
    f.put("test.glb", glb(&doc, &bin));
    f.put("test.obj", "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
    let root = f.0.to_str().unwrap();
    let id = f.0.file_name().unwrap().to_str().unwrap().to_owned();
    let open = |name| open_model(id.clone(), root.to_string(), format!("{root}/{name}"), None);
    open("test.obj").await.unwrap();
    assert!(!MODELS.lock().unwrap().contains_key(&id));
    assert!(open("missing.obj").await.is_err());
    assert!(!MODELS.lock().unwrap().contains_key(&id));
    open("test.glb").await.unwrap();
    assert!(open("test.glb").await.is_err());
    sample_model_pose(id.clone(), Some(0), 1.5).await.unwrap();
    release_model(id.clone());
    release_model(id.clone());
    assert!(sample_model_pose(id.clone(), Some(0), 1.5).await.is_err());
    assert!(!MODELS.lock().unwrap().contains_key(&id));
}

#[test]
fn step_and_hermite_use_time_in_seconds_and_snap_at_exact_keys() {
    use rig::{Channel, Clip, Interpolation::*, Node, Path};
    let mut rig = Rig::default();
    rig.nodes.push(Node::default());
    rig.clips.push(Clip {
        name: "Test".into(),
        duration: 4.,
        channels: vec![
            Channel {
                node: 0,
                path: Path::Translation,
                interpolation: Cubic,
                times: vec![0., 4.],
                values: vec![
                    0., 0., 0., 0., 0., 0., 2., 0., 0., 0., 0., 0., 4., 0., 0., 0., 0., 0.,
                ],
            },
            Channel {
                node: 0,
                path: Path::Scale,
                interpolation: Step,
                times: vec![1., 2., 3.],
                values: vec![1., 1., 1., 2., 2., 2., 3., 3., 3.],
            },
        ],
    });
    rig.prepare().unwrap();
    let pose = rig.pose(Some(0), 2.).unwrap();
    assert_eq!(pose.matrices[0][12], 3.);
    assert_eq!(pose.matrices[0][0], 2.);
    assert_eq!(rig.pose(Some(0), 0.).unwrap().matrices[0][0], 1.);
}

#[test]
fn gltf_external_and_inline_buffers_share_geometry_and_measure_only_selected_nodes() {
    let f = Fixture::new();
    let mut data = floats(&[
        0., 0., 0., 9., 1., 0., 0., 9., 1., 1., 0., 9., 0., 1., 0., 9.,
    ]);
    data.extend([0, 1, 2, 3, 3, 0, 0, 0]);
    data.extend(floats(&[0., 2., 0.]));
    let mut doc = json!({
        "asset":{"version":"2.0"},"buffers":[{"uri":"../shared%20asset.bin","byteLength":84}],
        "bufferViews":[{"buffer":0,"byteLength":64,"byteStride":16},{"buffer":0,"byteOffset":64,"byteLength":5},
          {"buffer":0,"byteOffset":72,"byteLength":12}],
        "accessors":[{"bufferView":0,"count":4,"type":"VEC3","componentType":5126,
             "sparse":{"count":1,"indices":{"bufferView":1,"byteOffset":4,"componentType":5121},"values":{"bufferView":2}}},
             {"bufferView":1,"count":4,"type":"SCALAR","componentType":5121}],
        "meshes":[{"primitives":[{"mode":6,"indices":1,"attributes":{"POSITION":0},"material":0}]}],
        "materials":[{"name":"Gold","pbrMetallicRoughness":{"metallicFactor":0.95,"roughnessFactor":0.2}}],
        "scenes":[{"nodes":[0,1]},{"nodes":[2]}],"nodes":[{"mesh":0},{"mesh":0,"translation":[2,0,0]},{"mesh":0,"translation":[100,0,0]}]
    });
    f.put("shared asset.bin", &data);
    let info = f.info("sub/model.GLTF", doc.to_string());
    let budget = &info["budget"];
    assert_eq!(budget["triangles"], 4);
    assert_eq!(budget["vertices"], 4);
    assert_eq!(budget["submittedVertices"], 8);
    assert_eq!(budget["drawCalls"], 2);
    assert_eq!(budget["meshes"], 1);
    assert_eq!(budget["materials"], 1);
    assert_eq!(budget["dimensions"], json!([3.0, 2.0, 0.0]));
    assert_eq!(info["metresPerUnit"], 1.);
    assert_eq!(info["materials"][0]["roughness"], 0.2);
    doc["buffers"][0]["uri"] = Value::String(data_uri(&data));
    assert_eq!(f.info("inline.gltf", doc.to_string()), info);
    data[68] = 4;
    doc["buffers"][0]["uri"] = Value::String(data_uri(&data));
    assert!(f.model("bad.gltf", doc.to_string()).is_err());
}

#[test]
fn gpu_instances_share_buffers_follow_parent_animation_and_group_by_winding() {
    let f = Fixture::new();
    let data = floats(&[
        -1., 0., 0., 1., 0., 0., 0., 2., 0., -3., 0., 0., 0., 0., 0., 3., 0., 0., 1., 1., 1., -1.,
        1., 1., 1., 1., 1., 0., 2., 6., 1., 0., 8., 1., 0.,
    ]);
    let mut doc = json!({
        "asset":{"version":"2.0"},"extensionsRequired":["EXT_mesh_gpu_instancing"],
        "buffers":[{"byteLength":data.len()}],"bufferViews":[{"buffer":0,"byteLength":data.len()}],
        "accessors":[
            {"bufferView":0,"count":3,"type":"VEC3","componentType":5126},
            {"bufferView":0,"count":3,"type":"VEC3","componentType":5126,"byteOffset":36},
            {"bufferView":0,"count":3,"type":"VEC3","componentType":5126,"byteOffset":72},
            {"bufferView":0,"count":2,"type":"SCALAR","componentType":5126,"byteOffset":108},
            {"bufferView":0,"count":2,"type":"VEC3","componentType":5126,"byteOffset":116}
        ],
        "nodes":[{"mesh":0,"translation":[6,1,0],"extensions":{
            "EXT_mesh_gpu_instancing":{"attributes":{"TRANSLATION":1,"SCALE":2}}
        }}],
        "materials":[{}],"meshes":[{"primitives":[{"attributes":{"POSITION":0},"material":0}]}],
        "animations":[{"name":"Pan","samplers":[{"input":3,"output":4}],
            "channels":[{"sampler":0,"target":{"node":0,"path":"translation"}}]}]
    });
    let (packet, rig) = f.model("batch.glb", glb(&doc, &data)).unwrap();
    let info = directory(&packet);
    assert_eq!(info["budget"]["min"], json!([2., 1., 0.]));
    assert_eq!(info["budget"]["max"], json!([10., 3., 0.]));
    assert_eq!(info["budget"]["drawCalls"], 2);
    assert_eq!(info["budget"]["vertices"], 3);
    assert_eq!(info["budget"]["submittedVertices"], 9);
    assert_eq!(info["budget"]["triangles"], 3);
    assert_eq!(info["draws"][0]["instances"], 2);
    assert_eq!(info["draws"][1]["instances"], 1);
    let pose = rig.pose(Some(0), 1.).unwrap();
    assert_eq!(pose.matrices[1][12], 4.);
    assert_eq!(pose.matrices[2][12], 10.);
    assert_eq!(pose.matrices[3][12], 7.);
    assert_eq!(pose.matrices[3][0], -1.);
    doc["accessors"][2]["count"] = json!(2);
    assert!(f.model("batch.glb", glb(&doc, &data)).is_err());
}

#[test]
fn gltf_rejects_excess_structure_and_non_finite_materials_and_keeps_texture_fallbacks() {
    let f = Fixture::new();
    let many = format!("[{}null]", "{},".repeat(230_000));
    assert!(matches!(f.model("many.gltf",many), Err(e) if e.contains("metadata")));
    let (mut doc, bin) = animated();
    doc["materials"] = json!([{"emissiveFactor":[1e30,0.,0.],"extensions":{
        "KHR_materials_emissive_strength":{"emissiveStrength":1e30}}}]);
    assert!(f.model("overflow.glb", glb(&doc, &bin)).is_err());
    doc["materials"] = json!([{"pbrMetallicRoughness":{"baseColorTexture":{"index":0}}}]);
    doc["images"] = json!([{"uri":"test.jpg"},{"uri":"missing.webp"}]);
    doc["textures"] = json!([{"source":0,"extensions":{"EXT_texture_webp":{"source":1}}}]);
    f.put(
        "test.jpg",
        [255, 216, 255, 255, 192, 0, 8, 8, 2, 0, 4, 0, 0],
    );
    let info = f.info("fallback.glb", glb(&doc, &bin));
    assert_eq!(info["materials"][0]["base"]["image"], 0);
    doc["extensionsRequired"] = json!(["KHR_draco_mesh_compression"]);
    assert!(matches!(f.model("draco.glb",glb(&doc,&bin)), Err(e) if e.contains("Draco")));
}

#[test]
fn obj_material_textures_negative_indices_and_concave_faces() {
    let f = Fixture::new();
    let png=STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=").unwrap();
    f.put("materials/wood grain.png", png);
    f.put(
        "materials/wood.mtl",
        "newmtl Wood\nKd 1 1 1\nmap_Kd wood grain.png\nmap_Pr wood grain.png\n\
         map_Pm wood grain.png\nmap_d wood grain.png\nd 1\nmap_AO wood grain.png\n",
    );
    let info = f.info(
        "asset.obj",
        r#"mtllib materials/wood.mtl
v 0 0 0
v 2 0 0
v 2 2 0
v 1 1 0
v 0 2 0
vt 0 0
vt 1 0
vt 1 1
vt .5 .5
vt 0 1
usemtl Wood
f -5/1 -4/2 -3/3 -2/4 -1/5"#,
    );
    assert_eq!(info["budget"]["triangles"], 3);
    assert_eq!(info["budget"]["missingNormals"], 1);
    assert_eq!(info["budget"]["missingUv"], 0);
    assert_eq!(info["textures"][0]["width"], 1);
    assert_eq!(info["textures"].as_array().unwrap().len(), 1);
    for slot in ["base", "roughnessMap", "metallicMap", "opacityMap", "ao"] {
        assert_eq!(info["materials"][0][slot]["image"], 0, "{slot}");
    }
    assert_eq!(info["materials"][0]["blend"], true);
    assert_eq!(info["textures"][0]["mime"], "image/png");
}

#[test]
fn obj_reuses_materials_within_each_mesh_and_preserves_sharp_edges() {
    let f = Fixture::new();
    f.put("flags.mtl", "newmtl Red\nKd 1 0 0\nnewmtl Blue\nKd 0 0 1\n");
    let obj = "mtllib flags.mtl\nv 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\n\
        o Cape\ns 1\nusemtl Blue\nf 1 2 3\nusemtl Red\nf 3 2 1\nusemtl Blue\nf 1 3 4\n\
        o Trim\nl 1 2 3\np 4\n";
    let info = f.info("flags.obj", obj);
    let b = &info["budget"];
    assert_eq!(b["meshes"], 2);
    assert_eq!(b["materials"], 2);
    assert_eq!(b["triangles"], 3);
    assert_eq!(b["lines"], 2);
    assert_eq!(b["points"], 1);
    assert_eq!(b["vertices"], 11);
    assert_eq!(b["drawCalls"], 4);
    assert_eq!(info["geometry"][0]["count"], 6);
    assert!(info["geometry"][0]["uv"].is_null());
    assert!(info["geometry"][0]["color"].is_null());
    let hard = f.info("flags.obj", obj.replace("s 1", "s off"));
    assert_eq!(hard["budget"]["vertices"], 13);
}

#[test]
fn both_stl_encodings_even_with_solid_binary_header() {
    let f = Fixture::new();
    let txt=b"solid a\n facet normal 0 0 1\n outer loop\n vertex 0 0 0\n vertex 1 0 0\n vertex 0 2 0\n endloop\n endfacet\nendsolid";
    let mut stl = vec![0u8; 80];
    stl[..5].copy_from_slice(b"solid");
    stl.extend(1u32.to_le_bytes());
    stl.extend(floats(&[0., 0., 1., 0., 0., 0., 1., 0., 0., 0., 2., 0.]));
    stl.extend([0, 0]);
    let ascii = f.info("text.stl", txt);
    let binary = f.info("binary.stl", &stl);
    assert_eq!(ascii, binary);
    assert_eq!(ascii["budget"]["triangles"], 1);
    assert_eq!(ascii["budget"]["missingNormals"], 0);
    assert_eq!(ascii["budget"]["missingUv"], 1);
    assert!(ascii["metresPerUnit"].is_null());
    stl.pop();
    assert!(f.model("bad.stl", stl).is_err());
}

#[test]
fn ply_face_coordinates_only_split_real_uv_seams() {
    let f = Fixture::new();
    let plane = "ply\nformat ascii 1.0\nelement vertex 4\nproperty float x\nproperty float y\nproperty float z\nelement face 2\nproperty list uchar int vertex_indices\nproperty list uchar float texcoord\nend_header\n0 0 0\n1 0 0\n1 1 0\n0 1 0\n3 0 1 2 6 0 0 1 0 1 1\n3 0 2 3 6 0 0 1 1 0 1\n";
    let info = f.info("plane.ply", plane);
    assert_eq!(info["budget"]["vertices"], 4);
    assert_eq!(info["budget"]["missingUv"], 0);
    let split = plane.replace("3 0 2 3 6 0 0", "3 0 2 3 6 0.4 0");
    assert_eq!(f.info("plane.ply", split)["budget"]["vertices"], 5);
}

#[test]
fn ply_binary_both_endiannesses_and_reordered_coloured_point_cloud() {
    let f = Fixture::new();
    let mut reference = None;
    for big in [true, false] {
        let order = if big { "big" } else { "little" };
        let mut bytes=format!("ply\nformat binary_{order}_endian 1.0\nelement vertex 3\nproperty float z\nproperty float x\nproperty float y\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n").into_bytes();
        for v in [0f32, 0., 0., 0., 1., 0., 0., 0., 2.] {
            bytes.extend(if big {
                v.to_be_bytes()
            } else {
                v.to_le_bytes()
            });
        }
        bytes.push(3);
        for k in [0i32, 1, 2] {
            bytes.extend(if big {
                k.to_be_bytes()
            } else {
                k.to_le_bytes()
            });
        }
        let info = f.info("tri.ply", &bytes);
        assert_eq!(info["budget"]["triangles"], 1);
        assert_eq!(info["budget"]["dimensions"], json!([1.0, 2.0, 0.0]));
        if let Some(expected) = reference {
            assert_eq!(info, expected);
        }
        reference = Some(info);
        bytes.pop();
        assert!(f.model("bad.ply", bytes).is_err());
    }
    let data="ply\r\nformat ascii 1.0\r\nelement vertex 2\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n0 3 2 255 0 32\n2 1 -2 0 1 255";
    let (packet, _) = f.model("cloud.ply", data).unwrap();
    let info = directory(&packet);
    assert_eq!(info["budget"]["points"], 2);
    assert_eq!(info["budget"]["triangles"], 0);
    let at = info["geometry"][0]["color"].as_u64().unwrap() as usize;
    assert_eq!(packet[at..at + 8], [255, 0, 32, 255, 0, 1, 255, 255]);
}

#[test]
fn off_triangulates_and_invalid_indices_are_rejected() {
    let f = Fixture::new();
    let mesh = "OFF\n# rectangle\n4 1 0\n0 0 0\n1 0 0\n1 2 0\n0 2 0\n4 0 1 2 3\n";
    let info = f.info("quad.off", mesh);
    assert_eq!(info["budget"]["triangles"], 2);
    assert!(f
        .model("bad.off", mesh.replace("4 0 1 2 3", "4 0 1 2 8"))
        .is_err());
}

#[test]
fn fbx_smooth_normals_and_material_reuse_keep_indexed_draws() {
    let f = Fixture::new();
    let model = r#"Objects: {
    Geometry: 1, "Geometry::Plane", "Mesh" {
        Vertices: *12 { a: 0,0,0, 1,0,0, 1,1,0, 0,1,0 }
        PolygonVertexIndex: *9 { a: 0,1,-3, 0,2,-4, 0,2,-4 }
        LayerElementNormal: 0 {
            MappingInformationType: "ByPolygonVertex"
            Normals: *27 { a: 0,0,1,0,0,1,0,0,1, 0,0,1,0,0,1,0,0,1, 0,0,1,0,0,1,0,0,1 }
        }
        LayerElementMaterial: 0 {
            MappingInformationType: "ByPolygon"
            Materials: *3 { a: 0,1,0 }
        }
    }
}
"#;
    let info = f.info("plane.fbx", model);
    assert_eq!(info["budget"]["vertices"], 7);
    assert_eq!(info["budget"]["drawCalls"], 2);
    assert_eq!(info["budget"]["missingNormals"], 0);
    assert_eq!(info["budget"]["triangles"], 3);
}

#[test]
fn ascii_fbx_converts_model_connections_corner_uv_and_scale() {
    let f = Fixture::new();
    let text = r#"; FBX 7.4.0
GlobalSettings: {
    Properties70: {
        P: "UnitScaleFactor", "double", "Number", "", 100
        P: "UpAxis", "int", "Integer", "", 2
    }
}
Objects: {
    Geometry: 1, "Geometry::Plane", "Mesh" {
        Vertices: *9 { a: 0,0,0,1,0,0,
                 0,2,0 }
        PolygonVertexIndex: *3 { a: 0,1,-3 }
        LayerElementUV: 0 {
            MappingInformationType: "ByPolygonVertex"
            ReferenceInformationType: "IndexToDirect"
            UV: *6 { a: 0,0,1,0,0,1 }
            UVIndex: *3 { a: 0,1,2 }
        }
    }
    Model: 2, "Model::Child", "Mesh" {
        Properties70: {
            P: "Lcl Scaling", "Lcl Scaling", "", "A",2,3,1
        }
    }
    Model: 3, "Model::Parent", "Null" {
        Properties70: {
            P: "Lcl Translation", "Lcl Translation", "", "A",5,-1,0
        }
    }
    Material: 4, "Material::Bronze", "" { }
}
Connections: {
    C: "OO",1,2
    C: "OO",4,2
    C: "OO",2,3
}
"#;
    let info = f.info("static.fbx", text);
    assert_eq!(info["budget"]["triangles"], 1);
    assert_eq!(info["budget"]["dimensions"], json!([2.0, 6.0, 0.0]));
    assert_eq!(info["budget"]["min"], json!([5.0, -1.0, 0.0]));
    assert_eq!(info["budget"]["missingUv"], 0);
    assert_eq!(info["materials"][0]["name"], "Bronze");
    assert_eq!(info["metresPerUnit"], 1.);
    assert_eq!(info["upAxis"], "Z");
}

#[test]
fn blender_fbx_links_separate_principled_maps_without_reinterpreting_other_exporters() {
    let f = Fixture::new();
    let png = STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4c+YwAATDAlwee23PAAAAAElFTkSuQmCC").unwrap();
    f.put("test.png", png);
    let model = r#"FBXHeaderExtension: {
    Creator: "Blender (stable FBX IO)"
}
Objects: {
    Geometry: 1, "Geometry::Plane", "Mesh" {
        Vertices: *9 { a: 0,0,0,1,0,0,0,1,0 }
        PolygonVertexIndex: *3 { a: 0,1,-3 }
    }
    Model: 2, "Model::Plane", "Mesh" { }
    Material: 3, "Material::Surface", "" {
        Properties70: {
            P: "ShininessExponent", "double", "Number", "", 36
            P: "ReflectionFactor", "double", "Number", "", 0.75
        }
    }
    Texture: 4, "Texture::Metal", "" { RelativeFilename: "test.png" }
    Texture: 5, "Texture::Rough", "" { RelativeFilename: "test.png" }
    Texture: 6, "Texture::Alpha", "" { RelativeFilename: "test.png" }
}
Connections: {
    C: "OO",1,2
    C: "OO",3,2
    C: "OP",4,3,"ReflectionFactor"
    C: "OP",5,3,"ShininessExponent"
    C: "OP",6,3,"TransparencyFactor"
}
"#;
    let blender = f.info("blender.fbx", model);
    let m = &blender["materials"][0];
    assert_eq!(m["metallicMap"]["image"], 0);
    assert_eq!(m["roughnessMap"]["image"], 1);
    assert_eq!(m["opacityMap"]["image"], 2);
    assert_eq!(m["blend"], true);
    assert!((m["roughness"].as_f64().unwrap() - 0.4).abs() < 1e-5);
    assert_eq!(m["metallic"], 0.75);
    let other = f.info("phong.fbx", model.replace("Blender", "Other"));
    let m = &other["materials"][0];
    assert!(m["roughnessMap"].is_null() && m["opacityMap"].is_null() && m["metallicMap"].is_null());
    assert_eq!(m["blend"], false);
}

#[cfg(unix)]
fn binary_fbx(wide: bool) -> Vec<u8> {
    fn record(
        out: &mut Vec<u8>,
        n: usize,
        name: &str,
        count: u64,
        data: &[u8],
        children: impl FnOnce(&mut Vec<u8>),
    ) {
        let start = out.len();
        out.extend(&[0; 8][..n]);
        out.extend(&count.to_le_bytes()[..n]);
        out.extend(&(data.len() as u64).to_le_bytes()[..n]);
        out.push(name.len() as u8);
        out.extend(name.as_bytes());
        out.extend(data);
        let before = out.len();
        children(out);
        if out.len() > before {
            out.resize(out.len() + n * 3 + 1, 0);
        }
        let end = out.len() as u64;
        out[start..start + n].copy_from_slice(&end.to_le_bytes()[..n]);
    }
    let mut bytes = b"Kaydara FBX Binary  \0\x1a\0".to_vec();
    let width = if wide { 8 } else { 4 };
    bytes.extend((if wide { 7500u32 } else { 7400u32 }).to_le_bytes());
    record(&mut bytes, width, "Objects", 0, &[], |out| {
        record(
            out,
            width,
            "Geometry",
            3,
            b"L\x01\0\0\0\0\0\0\0S\x01\0\0\0TS\x04\0\0\0Mesh",
            |out| {
                let mut array = b"d\x09\0\0\0\x01\0\0\0\x14\0\0\0".to_vec();
                // The nine doubles [0,0,0, 1,0,0, 0,2,0] in a zlib stream.
                array.extend([
                    120, 156, 99, 96, 192, 7, 62, 216, 227, 149, 102, 96, 112, 128, 49, 0, 51, 255,
                    1, 112,
                ]);
                record(out, width, "Vertices", 1, &array, |_| {});
                let mut array = b"i\x03\0\0\0\0\0\0\0\x0c\0\0\0".to_vec();
                for v in [0i32, 1, -3] {
                    array.extend(v.to_le_bytes());
                }
                record(out, width, "PolygonVertexIndex", 1, &array, |_| {});
            },
        );
    });
    bytes.resize(bytes.len() + width * 3 + 1, 0);
    bytes
}

#[cfg(unix)]
#[test]
fn binary_fbx_handles_32_and_64_bit_records_and_compressed_arrays() {
    let f = Fixture::new();
    for wide in [false, true] {
        let mut bytes = binary_fbx(wide);
        let info = f.info("mesh.fbx", &bytes);
        assert_eq!(info["budget"]["triangles"], 1);
        assert_eq!(info["budget"]["dimensions"], json!([1.0, 2.0, 0.0]));
        let p = bytes
            .windows(4)
            .position(|w| w == [120, 156, 99, 96])
            .unwrap();
        bytes[p] = 0;
        assert!(f.model("bad.fbx", bytes).is_err());
    }
}

#[test]
fn resources_cannot_escape_the_project_or_fetch_urls() {
    use source::Resource;
    let f = Fixture::new();
    let mut source = f.source("sub/a.gltf");
    for uri in [
        "https://example.test/asset.bin",
        "file:///tmp/other.bin",
        "//host/abc.bin",
        "../../escape.bin",
        "..%2f%2e%2e%2fescape.bin",
        "bad%00.bin",
        "bad%xx.bin",
        "foo.txt",
        "/absolute.bin",
        "C:\\tmp\\a.bin",
    ] {
        assert!(source.resource(uri, Resource::Buffer).is_err());
    }
    assert!(Source::new("/test", "/test-other/mesh.obj", None, Arc::default()).is_err());
    #[cfg(unix)]
    {
        let outside = Fixture::new();
        outside.put("other.bin", b"data");
        std::os::unix::fs::symlink(outside.0.join("other.bin"), f.0.join("link.bin")).unwrap();
        assert!(source.resource("../link.bin", Resource::Buffer).is_err());
    }
    assert!(
        Source::new("/", "/test.obj", None, Arc::new(AtomicBool::new(true)))
            .unwrap()
            .main_file()
            .is_err()
    );
}

#[test]
fn invalid_formats_are_rejected_without_panics_or_large_allocations() {
    let f = Fixture::new();
    assert!(matches!(
        f.model("pointer.glb", "version https://git-lfs.github.com/spec/v1\n"),
        Err(e) if e.contains("Git LFS")
    ));
    let (doc, bin) = animated();
    let glb = glb(&doc, &bin);
    for len in [0, 1, 7, 18, 24, glb.len() - 1] {
        assert!(f.model("bad.glb", &glb[..len]).is_err());
    }
    for path in [
        "bad.obj", "bad.off", "bad.stl", "bad.ply", "bad.fbx", "bad.glb", "bad.gltf",
    ] {
        for data in [
            b"".as_slice(),
            b"?\0",
            b"unexpected",
            b"v NaN 0 0\n",
            b"f 0 1 2",
            &[255; 120],
        ] {
            assert!(f.model(path, data).is_err(), "unexpected success {path}");
        }
    }
    let mut wrong = doc.clone();
    wrong["buffers"][0]["uri"] = Value::String(data_uri(&bin));
    for (field, v) in [
        ("/accessors/0/count", json!(u64::MAX)),
        ("/bufferViews/0/byteOffset", json!(u64::MAX)),
        ("/nodes/1/children", json!([0])),
        ("/skins/0/joints", json!([0, 8])),
        ("/animations/0/channels/1/target/node", json!(888)),
    ] {
        let mut bad = wrong.clone();
        let (parent, key) = field.rsplit_once('/').unwrap();
        bad.pointer_mut(parent).unwrap()[key] = v;
        assert!(f.model("bad.gltf", bad.to_string()).is_err(), "{field}");
    }
}

#[test]
fn standalone_model_scopes_external_resources_to_its_own_folder() {
    let f = Fixture::new();
    f.put("mesh.bin", [0u8; 4]);
    f.put("sub/mesh.bin", [1u8; 4]);
    let file = f.0.join("sub/mesh.gltf");
    let mut source = Source::new("/", file.to_str().unwrap(), None, Arc::default()).unwrap();
    assert_eq!(
        source
            .resource("mesh.bin", source::Resource::Buffer)
            .unwrap(),
        vec![1u8; 4]
    );
    assert!(source
        .resource("../mesh.bin", source::Resource::Buffer)
        .is_err());
}

#[test]
fn image_size_checked_without_decoding_pixels() {
    let jpg = [255, 216, 255, 255, 192, 0, 8, 8, 2, 0, 4, 0, 0];
    assert_eq!(texture::dimensions(&jpg), Some((1024, 512, "image/jpeg")));
    for n in 0..jpg.len() {
        assert_eq!(texture::dimensions(&jpg[..n]), None);
    }
    let mut webp = b"RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0".to_vec();
    webp.extend([31, 0, 0, 63, 0, 0]);
    assert_eq!(texture::dimensions(&webp), Some((32, 64, "image/webp")));
    assert_eq!(texture::dimensions(b"<svg/>"), None);
}

#[test]
fn large_maps_preserve_the_source_resolution_when_reduced_or_skipped() {
    let mut scene = Scene::default();
    let png = |size: u32| {
        let mut header = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        header.extend(size.to_be_bytes());
        header.extend(size.to_be_bytes());
        header
    };
    assert_eq!(scene.texture(png(8192), "albedo"), Some(0));
    let map = &scene.textures[0];
    assert_eq!((map.width, map.height), (8192, 8192));
    assert_eq!((map.preview_width, map.preview_height), (4096, 4096));
    assert_eq!(scene.texture(png(16384), "normal"), None);
    let skipped = &scene.textures[1];
    assert_eq!(skipped.width, 16384);
    assert_eq!(skipped.preview_width, 0);
    assert!(skipped.bytes.is_empty());
}

#[test]
fn gltf_preserves_tangent_morphs_and_reports_an_absent_second_uv_set() {
    let f = Fixture::new();
    let (mut doc, bin) = animated();
    let p = &mut doc["meshes"][0]["primitives"][0];
    p["attributes"]["TANGENT"] = json!(2);
    p["targets"][0]["TANGENT"] = json!(7);
    p["material"] = json!(0);
    doc["materials"] = json!([{"normalTexture":{"index":0,"texCoord":1}}]);
    doc["images"] = json!([{"uri":"map.jpg"}]);
    doc["textures"] = json!([{"source":0}]);
    f.put("map.jpg", [255, 216, 255, 255, 192, 0, 8, 8, 2, 0, 4, 0, 0]);
    let info = f.info("tangent.glb", glb(&doc, &bin));
    assert!(info["geometry"][0]["tangent"].is_number());
    assert_eq!(info["geometry"][0]["morphStride"], 3);
    assert!(info["warnings"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v.as_str().unwrap().contains("TEXCOORD_1")));
}

#[test]
fn normal_map_probe_packs_authored_generated_and_reflected_bases() {
    // All five quads should shade alike. The control uses a vertex normal
    // equal to the normalized RGB sample (204, 204, 195) in the other four.
    use scene::{Instance, Map, Material, Primitive};
    let mut scene = Scene::default();
    let png = STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4c+YwAATDAlwee23PAAAAAElFTkSuQmCC").unwrap();
    let image = scene.texture(png, "Normal").unwrap();
    scene.material(Material::default()).unwrap();
    scene
        .material(Material {
            normal: Some(Map::new(image)),
            ..Material::default()
        })
        .unwrap();
    let flat = [0., 0., 1.];
    let expected = math::normalize([153., 153., 135.], flat);
    for node in 0..5 {
        let mut transform = math::Transform::default();
        transform.translation[0] = node as f32 - 2.;
        if node == 4 {
            transform.scale[0] = -1.;
        }
        scene.rig.nodes.push(rig::Node {
            transform,
            ..Default::default()
        });
        let mut uv = vec![[0., 1.], [1., 1.], [1., 0.], [0., 0.]];
        for [u, v] in &mut uv {
            match node {
                2 => (*u, *v) = (1. - *v, 1. - *u),
                3 => *v = 1. - *v, // baked tangent overrides the derivative
                4 => *u = 1. - *u,
                _ => {}
            }
        }
        let geometry = scene
            .part(Primitive {
                mesh: node,
                positions: vec![
                    [-0.45, -0.45, 0.],
                    [0.45, -0.45, 0.],
                    [0.45, 0.45, 0.],
                    [-0.45, 0.45, 0.],
                ],
                indices: vec![0, 1, 2, 0, 2, 3],
                normals: vec![if node == 0 { expected } else { flat }; 4],
                tangents: if node == 3 {
                    vec![[1., 0., 0., 1.]; 4]
                } else {
                    vec![]
                },
                uv,
                ..Default::default()
            })
            .unwrap();
        scene
            .instance(Instance {
                geometry,
                node,
                material: Some(usize::from(node != 0)),
                skin: None,
            })
            .unwrap();
    }
    let (packet, _) = scene.pack("glb").unwrap();
    let info = directory(&packet);
    assert_eq!(info["budget"]["triangles"], 10);
    assert_eq!(info["budget"]["drawCalls"], 5);
    assert!(info["geometry"][2]["tangent"].is_null());
    assert!(info["geometry"][3]["tangent"].is_number());
    assert_eq!(info["warnings"], json!([]));
    // The local macOS preflight exercises these exact bytes in WKWebView.
    if let Some(dir) = std::env::var_os("AGENTS_TEST_MODEL_DIR") {
        fs::write(PathBuf::from(dir).join("normal-map.pack"), packet).unwrap();
    }
}
