# 3D Viewport

Open a model in the file explorer or right-click it and choose **Open in Canvas**. **View as → 3D Viewport** returns from the source or byte viewer. Save source edits before switching views. Use **Reload model from disk** after another tool exports a new version.

## Inspect a model

| Action | Control |
| --- | --- |
| Orbit | Drag, or focus the viewport and use the arrow keys |
| Pan | Shift-drag, right-drag or middle-drag |
| Zoom | Scroll over the model, pinch, or use `+` and `−` |
| Frame the model | Double-click, press **F** or click Reset view |
| Inspect an elevation | Choose Front, Back, Left, Right, Top, Bottom or Iso in **View**. Click **X**, **Y** or **Z** in the top-right corner to look along that file axis. |
| Rotate continuously | Click **Turntable spin**. Drag to stop. |
| Play a clip | Choose a clip and press Play. Scrubbing pauses playback. Select **Rest pose** to return to the authored transforms. |
| Play or spin | Press **Space** with the viewport focused. A model without clips spins. |
| Inspect joints | Open **Model inspector → Rig**, expand a branch and select a joint to highlight it. Larger rigs have a search field. |
| Share a preview | Choose **Sheet**, pick Orthographic or Turntable and click **Copy PNG**. Both layouts use the same pose. |

In a Canvas window, Cmd/Ctrl-scroll controls the workspace zoom. A tab remembers its view, shading, selected clip and position while you switch tabs. Closing the tab releases those settings. Hidden viewports suspend continuous drawing.

Use **PBR** for the material under studio lighting, **Matcap** for surface shape, **Wireframe** for visible edges, **Normals** for world-space normal directions and **UV Checker** for distortion. Pink in UV Checker marks primitives with missing texture coordinates.

### Read the budget

- **Triangles** counts all visible mesh instances in the selected scene, including copies. **Vertices** counts uploaded vertices once per shared primitive, including seams. **Instanced vertices** shows the submitted count when it differs. Lines and points are counted separately.
- **Draw calls** counts the base render pass. It excludes the grid, wire overlay and rig. The material count includes referenced materials. Material slots list the file's definitions.
- **Bounds** measures the rest pose in the file's original X/Y/Z axes. The up-axis control rotates the view. For models with a declared scale, **Show in** converts dimensions. For a unitless model, set **Source unit** only if you know the exporter settings. Unknown scales stay in model units.
- **Textures** reports source resolutions. **Asset checks** identifies missing normals and UVs, missing maps, downsampling and other preview limits. Generated normals affect only the preview.

## Send four views to an agent

![A GLB test model at 0.5 seconds in its walk cycle, shown from the front, back, left and an isometric angle at a shared scale.](model-viewer-sheet.png)

Call the read-only MCP tool `render_model_sheet` with `{}` to inspect the focused Canvas model or active editor model. Supply a workspace-relative or absolute `path` to inspect a file inside the current local or SSH workspace without opening a new tab. An open file's `tabId` also works. The equivalent JSON-RPC method is `model.render_sheet`.

For example, to inspect the topology and rig half a second into a walk cycle, pass

```json
{
  "path": "art/runner.glb",
  "clip": "Walk",
  "time": 0.5,
  "skeleton": true,
  "shading": "wireframe",
  "layout": "orthographic",
  "size": 1280
}
```

The result contains a PNG image block and JSON text with the view order, pose, scale, budget, texture sizes, warnings and available clips. All panels use one orthographic scale. A scale bar in the first panel corresponds to `unitsPerPixel` and, when known, `metresPerPixel`. The metadata separates a user-supplied `assumedSourceUnit` from the asset's declared scale.

| Argument | Options |
| --- | --- |
| `layout` | `orthographic` gives Front, Back, Left and Iso. `turntable` gives 0°, 90°, 180° and 270° from a slight elevation. |
| `shading` | `pbr`, `matcap`, `wireframe`, `normals` or `uv` |
| `clip`, `time` | Exact clip name or zero-based index and time in seconds. Use an index for duplicate names. A specified clip starts at zero by default. |
| `upAxis`, `skeleton` | `X`, `Y` or `Z` and an optional boolean joint overlay |
| `sourceUnit` | `m`, `cm`, `mm` or `in` for files without declared units |
| `size` | Square sheet edge from 512 to 2048 pixels, default 1280 |

An open viewport supplies its current shading and pose. An unopened file defaults to PBR and the rest pose. Capturing a different clip, time or angle leaves the user's camera and playback alone. For just the current view use `capture_screenshot`. For metadata without an image use `file_viewer_snapshot` on a loaded model.

## Export and compatibility

| Format | Preview support |
| --- | --- |
| [glTF 2.0](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html) and GLB | Embedded and relative resources, metallic-roughness materials, skins, morph targets, stepped, linear and cubic spline animation and [GPU instances](https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Vendor/EXT_mesh_gpu_instancing). Export uncompressed geometry with Draco and Meshopt disabled. |
| OBJ | Polygon meshes, lines, points, vertex colors and relative MTL libraries, including separate roughness, metallic, opacity, normal, emission and occlusion maps |
| STL | ASCII and binary triangle meshes |
| [FBX 7.x](https://code.blender.org/2013/08/fbx-binary-file-format-specification/) | Static mesh preview from ASCII or binary records, including compressed arrays on macOS and separate material maps from the [Blender FBX exporter](https://github.com/blender/blender/blob/main/scripts/addons_core/io_scene_fbx/export_fbx_bin.py). Export GLB for rig and animation playback. |
| [PLY](https://paulbourke.net/dataformats/ply/) | ASCII and both binary byte orders, mesh and point data. Gaussian splats preview as colored points. |
| OFF | Polygon geometry |

Keep external buffers, MTL files and PNG, JPEG or WebP textures with the model inside the workspace. The importer resolves relative paths locally or over the active SSH connection. It does not fetch remote URLs. GLB is convenient for a self-contained export.

The main file can be up to 192 MiB, with up to 320 MiB of aggregate input. Geometry previews allow up to 3 million uploaded vertices and 12 million indices. Additional limits apply to instancing, morph targets, animations and textures. Large maps may use a smaller preview or fall back to material factors. WebGL 2 is required for rendering.

Rust imports models, measures geometry and samples animation. The built-in webview uploads the geometry once and uses WebGL 2 for the viewport and sheet rendering. Large maps decode in a worker where supported. No additional Rust crates, JavaScript packages or external model converters are required.

## Checking a renderer change

Run `bash scripts/check-release.sh` for the importer and viewer tests. On macOS 14 or newer the preflight also renders a small Rust-generated scene in a private WKWebView. It compares normal-map shading on both sides of five cards, exercises every mode and exports a four-view PNG. The test needs no downloaded models.

For a manual check, try the [Khronos animated fox](https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/Fox) and [morph stress test](https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/MorphStressTest). Switch clips, scrub and request a sheet at another time. The live pose should stay where you left it. In the [generated tangent](https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/NormalTangentTest) and [mirrored tangent](https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/NormalTangentMirrorTest) tests, compare each mapped tile with its geometric counterpart from the front and back. The [ufbx sample collection](https://github.com/ufbx/ufbx/tree/master/data) includes Blender exports with nested meshes, shared geometry and embedded textures.
