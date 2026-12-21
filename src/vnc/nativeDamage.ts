// One bounded transfer per session. A pending tile always represents the
// latest committed pixels, even if a slow upload spans many network frames.
export type Region = { x: number; y: number; w: number; h: number; jpeg?: string };
type Tile = { left: number; top: number; right: number; bottom: number; source?: Region };

export function nativeDamage(
  master: HTMLCanvasElement, id: string, send: (bytes: Uint8Array) => Promise<void>,
  fail: (error: unknown) => void, onReady?: () => void,
) {
  const encoder = new TextEncoder();
  const name = encoder.encode(id);
  const tile = 768;
  const dirty = new Map<number, Tile>();
  let running = false, disposed = false, useJpeg = true;
  let width = 0, height = 0;
  let scheduled: number | undefined;
  // Track the initial tiles separately. A continuously changing desktop
  // may never drain the dirty queue, even after every tile has arrived.
  let pending = new Set<number>();
  function delivered(batch: Set<number>, keys: number[]) {
    if (disposed || pending !== batch || !batch.size) return;
    for (const key of keys) batch.delete(key);
    if (!batch.size) onReady?.();
  }
  function enqueue(region: Region) {
    const { x, y, w, h } = region;
    const right = Math.min(x + w, width), bottom = Math.min(y + h, height);
    if (x >= right || y >= bottom || right <= 0 || bottom <= 0) return;
    const direct = useJpeg && region.jpeg && x >= 0 && y >= 0 && x + w <= width && y + h <= height;
    for (let ty = Math.floor(Math.max(y, 0) / tile) * tile; ty < bottom; ty += tile) {
      for (let tx = Math.floor(Math.max(x, 0) / tile) * tile; tx < right; tx += tile) {
        const key = ty * width + tx;
        const old = dirty.get(key);
        const covered = !old || (x <= old.left && y <= old.top && right >= old.right && bottom >= old.bottom);
        dirty.set(key, {
          left: Math.min(old?.left ?? width, Math.max(x, tx)),
          top: Math.min(old?.top ?? height, Math.max(y, ty)),
          right: Math.max(old?.right ?? 0, Math.min(tx + tile, right)),
          bottom: Math.max(old?.bottom ?? 0, Math.min(ty + tile, bottom)),
          source: direct && covered ? region : undefined,
        });
      }
    }
  }
  function schedule() {
    // Coalesce multiple flips into one readback without polling the canvas.
    if (!disposed && !running && scheduled === undefined && dirty.size) scheduled = window.setTimeout(flush, 0);
  }
  function damage(x: number, y: number, w: number, h: number, regions?: Region[]) {
    if (disposed || !master.width || !master.height) return;
    if (width !== master.width || height !== master.height) {
      width = master.width;
      height = master.height;
      dirty.clear();
      enqueue({ x: 0, y: 0, w: width, h: height });
      pending = new Set(dirty.keys());
    } else if (regions?.length && regions.length <= 512) {
      for (const region of regions) enqueue(region);
    } else {
      enqueue({ x, y, w, h });
    }
    schedule();
  }
  function packet(x: number, y: number, w: number, h: number, bytes: Uint8ClampedArray | Uint8Array, compressed: boolean) {
    const data = new Uint8Array(28 + name.length + bytes.length);
    const header = new DataView(data.buffer);
    // High bit marks a bounded base64 JPEG instead of tightly packed RGBA8.
    [name.length | (compressed ? 0x80000000 : 0), width, height, x, y, w, h]
      .forEach((value, i) => header.setUint32(4 * i, value, true));
    data.set(name, 28);
    data.set(bytes, 28 + name.length);
    return data;
  }
  async function flush() {
    scheduled = undefined;
    running = true;
    try {
      const ctx = master.getContext("2d")!;
      const end = performance.now() + 6;
      while (!disposed && dirty.size) {
        const [key, box] = dirty.entries().next().value!;
        const batch = pending;
        const source = box.source;
        // A later operation can supersede part of a JPEG. Only send it if
        // all intersecting tiles still belong to that same operation.
        if (useJpeg && source?.jpeg) {
          const keys: number[] = [];
          for (let y = Math.floor(source.y / tile) * tile; y < source.y + source.h; y += tile) {
            for (let x = Math.floor(source.x / tile) * tile; x < source.x + source.w; x += tile) {
              keys.push(y * width + x);
            }
          }
          if (keys.every(k => dirty.get(k)?.source === source)) {
            for (const k of keys) dirty.delete(k);
            const size = [width, height];
            try {
              await send(packet(source.x, source.y, source.w, source.h, encoder.encode(source.jpeg), true));
              delivered(batch, keys);
            } catch {
              useJpeg = false;
              if (!disposed && size[0] === width && size[1] === height) enqueue(source);
            }
            if (performance.now() > end) break;
            continue;
          }
        }
        dirty.delete(key);
        const { left, top } = box;
        const w = box.right - left, h = box.bottom - top;
        if (w <= 0 || h <= 0) continue;
        await send(packet(left, top, w, h, ctx.getImageData(left, top, w, h).data, false));
        delivered(batch, [key]);
        if (performance.now() > end) break;
      }
    } catch (error) {
      if (!disposed) { dispose(); fail(error); }
    } finally {
      running = false;
      schedule();
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(scheduled);
    dirty.clear();
  }
  return { damage, dispose };
}
