// A 4K or 8K bitmap may still be lazily decoded when createImageBitmap
// resolves on WKWebView. Materialize opaque pixels here, before uploading
// them on the viewer thread. Keep the original straight-alpha bitmap for
// packed maps and translucent surfaces to avoid lossy premultiplication.
export type TextureJob = {
  source: Blob;
  options: ImageBitmapOptions;
  width: number;
  height: number;
};

function opaquePixels(image: ImageBitmap): ArrayBuffer | null {
  if (typeof OffscreenCanvas === "undefined") return null;
  const canvas = new OffscreenCanvas(image.width, image.height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(image, 0, 0);
  const { data } = ctx.getImageData(0, 0, image.width, image.height);
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) return null;
  }
  return data.buffer;
}

self.onmessage = async ({ data }: MessageEvent<TextureJob>) => {
  if (typeof createImageBitmap !== "function") {
    self.postMessage(null);
    return;
  }
  let image: ImageBitmap;
  try {
    image = await createImageBitmap(data.source, data.options);
  } catch {
    self.postMessage("decode error");
    return;
  }
  if (image.width !== data.width || image.height !== data.height) {
    image.close();
    self.postMessage("incorrect size");
    return;
  }
  let pixels: ArrayBuffer | null = null;
  try {
    pixels = opaquePixels(image);
  } catch {
    // A runtime without 2D offscreen readback can still transfer the image.
  }
  if (pixels) {
    image.close();
    self.postMessage(pixels, { transfer: [pixels] });
  } else {
    self.postMessage(image, { transfer: [image] });
  }
};
