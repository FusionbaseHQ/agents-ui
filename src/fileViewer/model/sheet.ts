import { poseBounds, type Camera } from "./camera";
import { ModelRenderer, type RenderOptions } from "./renderer";
import { checkSheetRequest, scaleBar, sheetPose, sheetViews, type PreviewState } from "./sheetPlan";
import { summarize, type EncodedView, type ModelFile, type ModelSheet, type PreviewImage, type SheetRequest } from "./types";

function surface(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Cannot allocate a 3D preview image.");
  return ctx;
}

function encode(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error("Cannot encode this model preview."));
    }, "image/png");
  });
}

// Only the MCP boundary needs base64. In-app previews and clipboard writes
// share the PNG blob directly, without a string or JS pixel conversion.
function base64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export async function captureViewport(renderer: ModelRenderer, camera: Camera, options: RenderOptions,
                                      maxWidth: number, maxHeight: number, pixelRatio: number): Promise<EncodedView> {
  const { width, height } = renderer.canvas;
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
  const ctx = surface(w, h);
  ctx.putImageData(renderer.capture(camera, options, w, h, undefined, 1, pixelRatio * scale), 0, 0);
  const data = await base64(await encode(ctx.canvas));
  return { mimeType: "image/png", data, width: w, height: h, sourceWidth: width, sourceHeight: height };
}

export async function previewSheet(renderer: ModelRenderer, path: string, request: SheetRequest,
                                   active?: PreviewState): Promise<PreviewImage> {
  checkSheetRequest(request);
  const { info } = renderer;
  const { clip, time } = sheetPose(info, request, active);
  if (request.sourceUnit && info.metresPerUnit != null)
    throw new Error("This model declares its units. Use sourceUnit only with unitless files.");
  const model = summarize(info, request.sourceUnit ?? active?.unit);
  const size = request.size ?? 1280;
  const shading = request.shading ?? active?.shading ?? "pbr";
  const upAxis = request.upAxis ?? active?.upAxis ?? info.upAxis ?? "Y";
  const skeleton = request.skeleton ?? active?.skeleton ?? false;
  const layout = request.layout ?? "orthographic";
  const cell = Math.floor((size - 2) / 2);
  const ctx = surface(size, size);
  ctx.fillStyle = "#495466";
  ctx.fillRect(0, 0, size, size);
  const font = Math.max(12, Math.round(size / 74));
  ctx.font = "600 " + font + "px system-ui, sans-serif";
  ctx.textBaseline = "top";
  const pose = clip === active?.clip && time === active.time ? renderer.pose : await renderer.sample(clip, time);
  const bounds = poseBounds(info, pose, skeleton);
  const { cameras, fit } = sheetViews(upAxis, layout, bounds);
  const unitsPerPixel = fit * Math.hypot(...bounds.dimensions) / cell;
  // No await while the requested pose is bound. Playback and user input
  // cannot run inside this block, even if sampling took several frames.
  const previous = renderer.pose;
  try {
    if (pose !== previous) renderer.setPose(pose);
    cameras.forEach(({ label, camera }, i) => {
      const x = i % 2 ? size - cell : 0;
      const y = i >= 2 ? size - cell : 0;
      const pixels = renderer.capture(camera, { shading, grid: false, selected: null, skeleton }, cell, cell, fit, 2);
      ctx.putImageData(pixels, x, y);
      ctx.fillStyle = "#6bd9da";
      ctx.fillRect(x + font, y + font, Math.ceil(font / 5), font);
      ctx.fillStyle = "#f4f6fb";
      ctx.fillText(label, x + Math.round(1.65 * font), y + font - 1);
    });
  } finally {
    if (pose !== previous) renderer.setPose(previous);
  }
  const bar = scaleBar(unitsPerPixel, model.metresPerUnit, cell);
  if (bar) {
    const height = Math.max(2, Math.round(font / 6));
    const y = cell - font - height;
    const length = Math.round(bar.length);
    ctx.fillStyle = "#bfcbd8";
    ctx.fillRect(font, y, length, height);
    ctx.fillRect(font, y - height, height, 3 * height);
    ctx.fillRect(font + length - height, y - height, height, 3 * height);
    ctx.fillText(bar.label, 1.5 * font + length, y - font / 2);
  }
  return {
    blob: await encode(ctx.canvas), mimeType: "image/png", width: size, height: size, sourceWidth: size, sourceHeight: size,
    capturedElement: "model_sheet", views: cameras.map(v => v.label),
    path, shading, layout, upAxis, skeleton, clipIndex: clip, clip: clip === null ? null : info.clips[clip].name, time,
    model, unitsPerPixel, metresPerPixel: model.metresPerUnit == null ? null : model.metresPerUnit * unitsPerPixel,
  };
}

export async function renderSheet(renderer: ModelRenderer, path: string, request: SheetRequest,
                                  active?: PreviewState): Promise<ModelSheet> {
  const { blob, ...sheet } = await previewSheet(renderer, path, request, active);
  return { ...sheet, data: await base64(blob) };
}

// A path-only request must never activate a tab, replace an unsaved editor,
// or leave a second copy of an animated model resident after the request.
export async function captureModelFile(file: ModelFile, request: SheetRequest) {
  checkSheetRequest(request);
  const renderer = new ModelRenderer();
  let timer: number | undefined;
  try {
    await Promise.race([
      renderer.load(file),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error("Loading the 3D model timed out.")), 24_000);
      }),
    ]);
    return await renderSheet(renderer, file.path, request);
  } finally {
    window.clearTimeout(timer);
    renderer.dispose();
  }
}
