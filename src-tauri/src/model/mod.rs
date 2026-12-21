//! Model previews share one importer and pose evaluator between the editor,
//! Project Canvas and MCP. Only animated models retain CPU data after upload.
mod bounds;
mod fbx;
mod gltf;
mod math;
mod mesh;
mod ply;
mod rig;
mod scene;
mod source;
#[cfg(test)]
pub(crate) mod tests;
mod texture;

use rig::Rig;
use scene::Scene;
use source::{extension, Source};
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, LazyLock, Mutex,
};
use tauri::ipc::Response;

type Result<T> = std::result::Result<T, String>;

struct Entry {
    cancelled: Arc<AtomicBool>,
    rig: Option<Arc<Rig>>,
}
static MODELS: LazyLock<Mutex<HashMap<String, Entry>>> = LazyLock::new(Default::default);
static LOADS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

fn import(mut source: Source) -> Result<(Vec<u8>, Rig)> {
    let format = extension(&source.path);
    if !matches!(
        format.as_str(),
        "glb" | "gltf" | "obj" | "stl" | "ply" | "fbx" | "off"
    ) {
        return Err("Choose a GLB, glTF, OBJ, STL, PLY, FBX or OFF model.".into());
    }
    let bytes = source.main_file()?;
    source.check()?;
    if bytes.starts_with(b"version https://git-lfs.github.com/spec/v1") {
        return Err(
            "This file is a Git LFS pointer. Fetch the model with Git LFS and retry.".into(),
        );
    }
    let mut scene = Scene::default();
    match format.as_str() {
        "glb" | "gltf" => gltf::parse(&mut source, &bytes, &mut scene)?,
        "obj" => mesh::obj(&mut source, &bytes, &mut scene)?,
        "stl" => mesh::stl(&bytes, &mut scene)?,
        "ply" => ply::parse(&mut source, &bytes, &mut scene)?,
        "fbx" => fbx::parse(&mut source, &bytes, &mut scene)?,
        _ => mesh::off(&bytes, &mut scene)?,
    }
    drop(bytes);
    source.check()?;
    scene.pack(&format)
}

#[tauri::command]
pub async fn open_model(
    id: String,
    root: String,
    path: String,
    target: Option<String>,
) -> Result<Response> {
    if id.is_empty() || id.len() > 128 {
        return Err("Invalid model handle.".into());
    }
    let cancelled = Arc::new(AtomicBool::new(false));
    let source = Source::new(&root, &path, target, cancelled.clone())?;
    {
        let mut models = MODELS.lock().map_err(|_| "Model viewer unavailable.")?;
        if models.len() >= 64 || models.contains_key(&id) {
            return Err("Too many active model requests.".into());
        }
        models.insert(
            id.clone(),
            Entry {
                cancelled: cancelled.clone(),
                rig: None,
            },
        );
    }
    let result = async {
        let permit = LOADS
            .acquire()
            .await
            .map_err(|_| "Model viewer shutting down.")?;
        tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            import(source)
        })
        .await
        .map_err(|_| "Could not decode this model.".to_owned())?
    }
    .await;
    let mut models = MODELS.lock().map_err(|_| "Model viewer unavailable.")?;
    if cancelled.load(Ordering::Relaxed) {
        return Err("Model load cancelled.".into());
    }
    if let Ok((_, rig)) = &result {
        if !rig.clips.is_empty() {
            let (bytes, rig) = result?;
            if let Some(entry) = models.get_mut(&id) {
                entry.rig = Some(Arc::new(rig));
            }
            return Ok(Response::new(bytes));
        }
    }
    models.remove(&id);
    drop(models);
    result.map(|(bytes, _)| Response::new(bytes))
}

#[tauri::command]
pub async fn sample_model_pose(id: String, clip: Option<usize>, time: f32) -> Result<Response> {
    let rig = MODELS
        .lock()
        .map_err(|_| "Model viewer unavailable.")?
        .get(&id)
        .and_then(|e| e.rig.clone())
        .ok_or("Model animation is no longer available.")?;
    Ok(Response::new(rig.pose(clip, time)?.to_bytes()))
}

#[tauri::command]
pub fn release_model(id: String) {
    if let Ok(mut models) = MODELS.lock() {
        if let Some(entry) = models.remove(&id) {
            entry.cancelled.store(true, Ordering::Relaxed);
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn reset() {
    if let Ok(mut models) = MODELS.lock() {
        for (_, entry) in models.drain() {
            entry.cancelled.store(true, Ordering::Relaxed);
        }
    }
}
