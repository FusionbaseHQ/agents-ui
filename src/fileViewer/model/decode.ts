import type { TextureJob } from "./textureWorker";
import type { ModelTexture } from "./types";

type Pixels = ArrayBuffer | ImageBitmap;

// A short-lived worker per large map bounds its scratch allocations and
// lets closing the tab interrupt an expensive decode. Imports are serial.
async function background(job: TextureJob, signal: AbortSignal): Promise<Pixels | null> {
  let worker: Worker;
  try {
    worker = new Worker(new URL("./textureWorker.ts", import.meta.url), { type: "module" });
  } catch {
    return null;
  }
  let cancel: () => void = () => {};
  try {
    return await new Promise<Pixels | null>((resolve, reject) => {
      cancel = () => reject(new DOMException("Model viewer closed", "AbortError"));
      signal.addEventListener("abort", cancel, { once: true });
      worker.onmessage = ({ data }: MessageEvent<Pixels | string | null>) => {
        if (typeof data === "string") reject(new Error(data));
        else resolve(data);
      };
      worker.onerror = event => {
        event.preventDefault();
        resolve(null);
      };
      worker.onmessageerror = () => resolve(null);
      worker.postMessage(job);
    });
  } finally {
    worker.terminate();
    signal.removeEventListener("abort", cancel);
  }
}

export async function decodeTexture(bytes: ArrayBuffer, tex: ModelTexture, signal: AbortSignal): Promise<Pixels> {
  if (signal.aborted) throw new DOMException("Model viewer closed", "AbortError");
  const { previewWidth: width, previewHeight: height } = tex;
  const source = new Blob([new Uint8Array(bytes, tex.offset, tex.length)], { type: tex.mime });
  const options: ImageBitmapOptions = { premultiplyAlpha: "none", colorSpaceConversion: "none" };
  if (tex.width !== width || tex.height !== height) {
    options.resizeWidth = width;
    options.resizeHeight = height;
    options.resizeQuality = "high";
  }
  if (tex.width * tex.height >= 1024 * 1024) {
    const result = await background({ source, options, width, height }, signal);
    if (result) return result;
  }
  if (signal.aborted) throw new DOMException("Model viewer closed", "AbortError");
  const bitmap = await createImageBitmap(source, options);
  if (bitmap.width !== width || bitmap.height !== height) {
    bitmap.close();
    throw new Error("Unexpected texture dimensions.");
  }
  return bitmap;
}
