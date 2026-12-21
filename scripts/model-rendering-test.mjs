// Bundled for the hidden WKWebView in check-native-canvas.m. Only IPC is
// replaced. Rust's model tests produce the same packet used by the editor.
import { ModelRenderer } from "../src/fileViewer/model/renderer";
import { renderSheet } from "../src/fileViewer/model/sheet";
import { camera } from "../src/fileViewer/model/camera";
import { modes } from "../src/fileViewer/model/types";

export async function run(packet) {
  let released = false;
  window.__TAURI_INTERNALS__ = {
    async invoke(method) {
      if (method === "open_model") return Uint8Array.from(atob(packet), c => c.charCodeAt(0)).buffer;
      if (method === "release_model") { released = true; return; }
      throw new Error("Unexpected model command " + method);
    },
  };
  const renderer = new ModelRenderer();
  const options = { grid: false, skeleton: false, selected: null };
  const file = { root: "/test", path: "/test/normal-map.glb", target: null };
  try {
    const info = await renderer.load(file);
    if (info.warnings.length) throw new Error(info.warnings.join(", "));
    const samples = [];
    for (const direction of ["Front", "Back"]) {
      const view = camera("Y", direction);
      // A six-unit orthographic width puts adjacent test cards 50 pixels apart.
      const fit = 80 / (50 * Math.hypot(...info.budget.dimensions));
      const { data } = renderer.capture(view, { ...options, shading: "pbr" }, 300, 80, fit);
      const rgb = x => data.slice((40 * 300 + x) * 4, (40 * 300 + x) * 4 + 3);
      const expected = rgb(direction === "Front" ? 50 : 250);
      for (let x = 50; x <= 250; x += 50) {
        const color = rgb(x);
        if (color.some((v, i) => Math.abs(v - expected[i]) > 3)) {
          throw new Error(direction + " card at " + x + " has RGB " + color + ", expected " + expected);
        }
      }
      samples.push(expected);
    }
    if (!samples[0].some((v, i) => Math.abs(v - samples[1][i]) > 12)) {
      throw new Error("The two sides should have different lighting.");
    }
    const gl = renderer.canvas.getContext("webgl2");
    for (const shading of modes) {
      renderer.render(camera(), { ...options, shading }, 360, 240, 1);
      if (gl.getError() !== gl.NO_ERROR) throw new Error("GPU error in " + shading);
    }
    const result = await renderSheet(renderer, file.path, { size: 512 });
    if (!result.data.startsWith("iVBOR") || result.views.join() !== "Front,Back,Left,Iso") {
      throw new Error("Expected a four-view PNG");
    }
  } finally {
    renderer.dispose();
    delete window.__TAURI_INTERNALS__;
  }
  if (!released) throw new Error("The viewer did not release its model.");
  return "Model normal maps, five shading modes, PNG sheet and teardown passed.";
}
