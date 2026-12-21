import type { nativeDamage, Region } from "./nativeDamage";

type Paint = (x: number, y: number, w: number, h: number) => void;
type Display = {
  _target: HTMLCanvasElement;
  _targetCtx: CanvasRenderingContext2D;
  _backbuffer: HTMLCanvasElement;
  _damageBounds: { left: number; top: number; right: number; bottom: number };
  _damage: Paint;
  drawImage(img: HTMLImageElement, x: number, y: number): void;
};

// Bound both the pending list for a hidden crop and the draw calls per flip.
// Merge overlapping changes before copying from the latest committed image.
export class Damage {
  left = Infinity;
  top = Infinity;
  right = 0;
  bottom = 0;
  private boxes: Region[] = [];
  private dense = false;

  add(x: number, y: number, w: number, h: number) {
    let right = x + w, bottom = y + h;
    this.left = Math.min(this.left, x);
    this.top = Math.min(this.top, y);
    this.right = Math.max(this.right, right);
    this.bottom = Math.max(this.bottom, bottom);
    if (this.dense) return;
    for (let i = 0; i < this.boxes.length;) {
      const box = this.boxes[i];
      if (x >= box.x + box.w || y >= box.y + box.h || right <= box.x || bottom <= box.y) {
        i++;
        continue;
      }
      if (x >= box.x && y >= box.y && right <= box.x + box.w && bottom <= box.y + box.h) return;
      x = Math.min(x, box.x);
      y = Math.min(y, box.y);
      right = Math.max(right, box.x + box.w);
      bottom = Math.max(bottom, box.y + box.h);
      this.boxes.splice(i, 1);
      i = 0;
    }
    if (this.boxes.length >= 12) this.dense = true;
    else this.boxes.push({ x, y, w: right - x, h: bottom - y });
  }

  paint(draw: Paint) {
    const w = this.right - this.left, h = this.bottom - this.top;
    if (w <= 0 || h <= 0) return;
    if (!this.dense && this.boxes.length > 1 && w * h >= 65536 &&
        this.boxes.reduce((sum, box) => sum + box.w * box.h, 0) * 2 < w * h) {
      for (const box of this.boxes) draw(box.x, box.y, box.w, box.h);
    } else {
      draw(this.left, this.top, w, h);
    }
  }

  reset() {
    this.boxes.length = 0;
    this.dense = false;
    this.left = this.top = Infinity;
    this.right = this.bottom = 0;
  }
}

// Display.flip() commits a bounding box even for tiny changes on different
// monitors. Only split an observed, complete 1:1 commit on this RFB instance.
// This includes queued image decodes, in their actual drawing order.
export function observeFramebuffer(
  master: HTMLCanvasElement, rfb: unknown, invalidate?: Paint,
  mirror?: () => ReturnType<typeof nativeDamage> | undefined,
) {
  const ctx = master.getContext("2d")!;
  const draw = ctx.drawImage;
  const display = (rfb as { _display?: Display })._display;
  let detach: (() => void) | undefined;
  let width = master.width, height = master.height;
  const changed = new Damage();
  const regions: Region[] = [];
  let complete = false;
  let collecting: ReturnType<typeof nativeDamage> | undefined;
  if (display && display._target === master && display._targetCtx === ctx && display._backbuffer &&
      display._damageBounds && typeof display._damage === "function" && typeof display.drawImage === "function") {
    const damage = display._damage, image = display.drawImage;
    let source: HTMLImageElement | undefined;
    display.drawImage = function (img, x, y) {
      source = img;
      try { image.call(this, img, x, y); } finally { source = undefined; }
    };
    display._damage = function (x, y, w, h) {
      const bounds = this._damageBounds;
      // A visibility change can install the observer midway through a frame.
      if (changed.left === Infinity) {
        complete = bounds.left >= bounds.right && bounds.top >= bounds.bottom;
        collecting = mirror?.();
      }
      damage.call(this, x, y, w, h);
      if (!complete) return;
      if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(w) || !Number.isInteger(h) ||
          x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > width || y + h > height) {
        complete = false;
        return;
      }
      changed.add(x, y, w, h);
      if (!collecting || regions.length > 512) return;
      const rect: Region = { x, y, w, h };
      if (source && w * h <= 4_194_304 && w * h >= 4096) {
        const src = source.src;
        const prefix = /^data:\s*image\/jpeg;base64,/i.exec(src);
        if (prefix && src.length < Math.min(w * h * 4, 4_194_304)) rect.jpeg = src.slice(prefix[0].length);
      }
      regions.push(rect);
    };
    detach = () => { display._damage = damage; display.drawImage = image; };
  }
  const transfer: Paint = (x, y, w, h) => {
    draw.call(ctx, display!._backbuffer, x, y, w, h, x, y, w, h);
    invalidate?.(x, y, w, h);
  };
  ctx.drawImage = (...args: [CanvasImageSource, ...number[]]) => {
    const [x, y, w, h] = args.length === 9 ? [args[5], args[6], args[7], args[8]] : [0, 0, master.width, master.height];
    const exact = complete && display && args.length === 9 && args[0] === display._backbuffer &&
      width === master.width && height === master.height && width === args[0].width && height === args[0].height &&
      args[1] === x && args[2] === y && args[3] === w && args[4] === h &&
      changed.left === x && changed.top === y && changed.right === x + w && changed.bottom === y + h;
    if (exact) {
      changed.paint(transfer);
    } else {
      Reflect.apply(draw, ctx, args);
      invalidate?.(x, y, w, h);
    }
    const sink = mirror?.();
    sink?.damage(x, y, w, h, exact && collecting === sink ? regions : undefined);
    collecting = undefined;
    width = master.width;
    height = master.height;
    changed.reset();
    regions.length = 0;
    complete = false;
  };
  return () => { ctx.drawImage = draw; detach?.(); };
}
