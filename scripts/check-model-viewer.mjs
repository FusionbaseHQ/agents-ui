#!/usr/bin/env node
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: {
    contents: ["camera", "types", "sheetPlan", "sheet", "viewport", "bridge", "decode"]
      .map(name => 'export * from "./' + name + '";').join("\n"),
    resolveDir: fileURLToPath(new URL("../src/fileViewer/model/", import.meta.url)),
  },
  bundle: true, write: false, format: "esm", tsconfigRaw: {},
  define: { "import.meta.url": JSON.stringify(import.meta.url) },
});
const {
  beginOrbit, camera, cameraFrame, checkSheetRequest, modelPath, poseBounds, positiveAxis, renderModelSheet, renderSheet,
  decodeTexture, scaleBar, sheetPose, sheetViews, summarize, viewportSize, zoomAt,
} = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

const budget = { min: [-21, -1, 0], max: [24, 5, 1], dimensions: [45, 6, 1] };
const info = {
  budget, format: "glb", clips: [{ name: "Idle", duration: 0.8 }, { name: "Walk", duration: 2 }],
  joints: [], warnings: [], textures: [], upAxis: "Y", matrices: 1, weights: 0,
  clipBounds: [[-25, -5, -12, 24, 6, 1], null],
};
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-5, [a, b].join(" != "));

test("models use a dedicated viewer without claiming other files", () => {
  for (const ext of ["glTF", "GLB", "OBJ", "stl", "Fbx", "ply", "off"]) {
    assert.equal(modelPath("/my file." + ext), true);
  }
  for (const file of ["notes.glb.md", "thing.fbxx", "box.obj/texture.png", "glb", "asset.mtl"]) {
    assert.equal(modelPath(file), false);
  }
});

test("large texture jobs receive only their own bytes, downsample and stop on close", async () => {
  const prior = globalThis.Worker;
  const jobs = [];
  let stopped = 0;
  globalThis.Worker = class {
    postMessage(job) { jobs.push({ worker: this, job }); }
    terminate() { stopped++; }
  };
  try {
    const bytes = new Uint8Array([0, 0, 12, 14, 16, 0]).buffer;
    const tex = {
      width: 8192, height: 8192, previewWidth: 4096, previewHeight: 4096,
      offset: 2, length: 3, mime: "image/png",
    };
    const closed = new AbortController();
    const first = decodeTexture(bytes, tex, closed.signal);
    const { worker, job } = jobs[0];
    assert.deepEqual([...new Uint8Array(await job.source.arrayBuffer())], [12, 14, 16]);
    assert.equal(job.options.resizeWidth, 4096);
    assert.equal(job.options.resizeHeight, 4096);
    assert.equal(job.options.premultiplyAlpha, "none");
    const pixels = new ArrayBuffer(4);
    worker.onmessage({ data: pixels });
    assert.equal(await first, pixels);
    const pending = decodeTexture(bytes, tex, closed.signal);
    closed.abort();
    await assert.rejects(pending, { name: "AbortError" });
    await assert.rejects(decodeTexture(bytes, tex, closed.signal), { name: "AbortError" });
    assert.equal(stopped, 2);
    assert.equal(jobs.length, 2);
  } finally {
    if (prior === undefined) delete globalThis.Worker;
    else globalThis.Worker = prior;
  }
});

test("orbit zoom keeps the point under the cursor fixed even at its limits", () => {
  const view = { ...camera(), panX: -0.5, panY: 0.3 };
  const x = 0.28, y = 0.7;
  const anchor = [(x - view.panX) / view.zoom, (y - view.panY) / view.zoom];
  for (const ratio of [0.85, 2.4, 1e5, 0.012, 1e-6]) {
    zoomAt(view, ratio, x, y);
    close(anchor[0] * view.zoom + view.panX, x);
    close(anchor[1] * view.zoom + view.panY, y);
    assert.ok(view.zoom >= 0.06 && view.zoom <= 120);
  }
  assert.deepEqual(viewportSize(301, 502, 2), { width: 602, height: 1004, ratio: 2 });
  const huge = viewportSize(8192, 4096, 2);
  assert.ok(huge.width * huge.height <= 8_389_000);
  close(huge.width / huge.height, 2);
});

function transform(mat, vec) {
  return [0, 1, 2, 3].map(i => vec.reduce((v, x, j) => v + mat[i + 4 * j] * x, 0));
}

test("orbit preserves a fitted elevation's zoom and still respects viewport resizes", () => {
  const c = camera("Y", "Front");
  zoomAt(c, 1.37, 0, 0);
  const fit = cameraFrame(c, budget, 2).height;
  beginOrbit(c);
  c.yaw += 1;
  beginOrbit(c);
  c.pitch += 0.3;
  close(cameraFrame(c, budget, 2).height, fit);
  close(cameraFrame(c, budget, 1).height, 2 * fit);
});

test("all four orthographic elevations fit asymmetric bounds at one scale, for every up axis", () => {
  for (const up of ["Y", "X", "Z"]) for (const layout of ["orthographic", "turntable"]) {
    const { cameras, fit } = sheetViews(up, layout, budget);
    assert.deepEqual(cameras.map(v => v.label), layout === "orthographic" ?
      ["Front", "Back", "Left", "Iso"] : ["0°", "90°", "180°", "270°"]);
    for (const entry of cameras) {
      const { view, projection, x, y, z } = cameraFrame(entry.camera, budget, 1, fit);
      for (const axis of [x, y, z]) close(Math.hypot(...axis), 1);
      const dot = (a, b) => a.reduce((v, n, k) => v + n * b[k], 0);
      close(dot(x, y), 0);
      close(dot(x, z), 0);
      close(dot(y, z), 0);
      for (let i = 0; i < 8; i++) {
        const pt = budget.min.map((lo, k) => i & (1 << k) ? budget.max[k] : lo);
        const clip = transform(projection, transform(view, [...pt, 1]));
        close(clip[3], 1);
        assert.ok(clip.slice(0, 3).every(v => Math.abs(v) < 1));
      }
    }
  }
});

test("the orientation buttons look down the original file axes for every up-axis choice", () => {
  for (const up of ["X", "Y", "Z"]) {
    ["X", "Y", "Z"].forEach((axis, i) => {
      const { z } = cameraFrame(camera(up, positiveAxis[up][axis]), budget, 1);
      close(z[i], 1);
    });
  }
});

test("clip selection accepts zero and follows the live pose only when no override is given", () => {
  const active = { clip: 1, time: 1.4 };
  assert.deepEqual(sheetPose(info, {}, active), active);
  assert.deepEqual(sheetPose(info, { clip: 0 }, active), { clip: 0, time: 0 });
  assert.deepEqual(sheetPose(info, { clip: "Walk", time: 1 }), { clip: 1, time: 1 });
  assert.deepEqual(sheetPose(info, {}), { clip: null, time: 0 });
  assert.throws(() => sheetPose(info, { clip: 2 }));
  assert.throws(() => sheetPose(info, { time: 1 }));
  assert.throws(() => sheetPose(info, { clip: "Idle", time: 1 }));
  assert.throws(() => sheetPose({ clips: [...info.clips, ...info.clips] }, { clip: "Idle" }));
  for (const request of [{ clip: -1 }, { layout: "x" }, { upAxis: "w" }, { sourceUnit: "px" }, { skeleton: 7 }, { shading: "bad" },
    { time: NaN }, { size: 511 }, { size: 2049 }, { size: 520.5 }, { tabId: "" }, { path: 37 }]) {
    assert.throws(() => checkSheetRequest(request));
  }
});

test("scale bars and physical bounds distinguish declared, assumed and unknown units", () => {
  const obj = { ...info, metresPerUnit: null };
  assert.equal(summarize(obj).dimensionsMetres, null);
  const model = summarize(obj, "mm");
  assert.equal(model.assumedSourceUnit, "mm");
  assert.deepEqual(model.dimensionsMetres, [0.045, 0.006, 0.001]);
  const gltf = summarize({ ...info, metresPerUnit: 1 }, "mm");
  assert.equal(gltf.assumedSourceUnit, null);
  assert.deepEqual(gltf.dimensionsMetres, [45, 6, 1]);
  assert.deepEqual(scaleBar(1, null, 512), { length: 100, label: "100 units" });
  assert.deepEqual(scaleBar(1, 0.001, 512), { length: 100, label: "10 cm" });
  assert.deepEqual(scaleBar(0.01, 0.001, 512), { length: 100, label: "1 mm" });
  assert.equal(scaleBar(0, 0.01, 512), null);
});

test("posing fits a moving mesh and optional skeleton without changing the rest budget", () => {
  const pose = new Float32Array(16 + 6);
  pose.set([-24, -2, -10, 23, 3, 1], 16);
  pose[13] = 50;
  const rig = { ...info, joints: [{ node: 0 }] };
  assert.deepEqual(poseBounds(rig, pose, false).dimensions, [47, 5, 11]);
  assert.deepEqual(poseBounds(rig, pose, false, 0).dimensions, [49, 11, 13]);
  assert.deepEqual(poseBounds(rig, pose, true).dimensions, [47, 52, 11]);
  assert.deepEqual(budget.dimensions, [45, 6, 1]);
});

test("MCP sheets use the matching live canvas and do not cross hosts or broaden the folder", async () => {
  const local = { modelViewer: () => ({ path: "/test/m.glb", target: null, sheet: () => "local" }) };
  const remote = { modelViewer: () => ({ path: "/test/m.glb", target: "render", sheet: () => "remote" }) };
  const editors = [local, remote];
  const req = { path: "m.glb" };
  assert.equal(await renderModelSheet(req, "/test", "render", editors), "remote");
  assert.equal(await renderModelSheet({ tabId: "/test/m.glb" }, "/test", null, editors), "local");
  await assert.rejects(renderModelSheet(req, "/test", "", []), /connecting/);
  await assert.rejects(renderModelSheet(req, "/", null, []), /inside/);
  await assert.rejects(renderModelSheet({ path: "../outside.glb" }, "/test", null, []), /inside/);
  await assert.rejects(renderModelSheet({ path: "/testing/outside.glb" }, "/test", null, []), /inside/);
  await assert.rejects(renderModelSheet({ path: "a.glb", tabId: "/test/m.glb" }, "/test", null, []), /different/);
  await assert.rejects(renderModelSheet({ tabId: "/test/m.glb" }, "/test", null, []), /not found/);
  await assert.rejects(renderModelSheet({ path: "/test/m.zip" }, "/test", null, []), /model path/);
});

test("capture restores the latest live pose after an async sample and after a GPU error", async () => {
  const prior = globalThis.document;
  const reader = globalThis.FileReader;
  globalThis.FileReader = class {
    readAsDataURL(blob) {
      assert.equal(blob.type, "image/png");
      this.result = "data:image/png;base64,abc";
      this.onload();
    }
  };
  const calls = [];
  globalThis.document = {
    createElement() {
      const canvas = { toBlob: (callback, type) => callback(new Blob(["data"], { type })) };
      canvas.getContext = () => ({
        canvas, fillRect() {}, fillText() {}, putImageData(_, x, y) { calls.push([x, y]); },
      });
      return canvas;
    },
  };
  try {
    const next = new Float32Array(16);
    const sampled = new Float32Array(16);
    const renderer = {
      info, pose: new Float32Array(16),
      async sample() {
        this.pose = next;
        return sampled;
      },
      setPose(data) { this.pose = data; },
      capture(view, options, w, h, fit, scale) {
        assert.equal(this.pose, sampled);
        assert.equal(view.ortho, true);
        assert.equal(options.shading, "wireframe");
        assert.ok(fit > 0 && scale > 1);
        assert.equal(w, 399);
        assert.equal(h, 399);
      },
    };
    const request = { size: 800, shading: "wireframe", clip: 1, time: 0.3 };
    const png = await renderSheet(renderer, "/model.glb", request);
    assert.deepEqual(calls, [[0, 0], [401, 0], [0, 401], [401, 401]]);
    assert.equal(png.clip, "Walk");
    assert.equal(png.clipIndex, 1);
    assert.equal(png.data, "abc");
    assert.equal(png.width, 800);
    assert.equal(renderer.pose, next);
    renderer.capture = () => { throw new Error("GPU error"); };
    await assert.rejects(renderSheet(renderer, "/model.glb", request), /GPU error/);
    assert.equal(renderer.pose, next);
  } finally {
    if (prior === undefined) delete globalThis.document;
    else globalThis.document = prior;
    if (reader === undefined) delete globalThis.FileReader;
    else globalThis.FileReader = reader;
  }
});
