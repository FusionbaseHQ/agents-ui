import { beginOrbit, camera, zoomAt, type Camera, type Preset } from "./camera";
import { ModelRenderer, type RenderOptions } from "./renderer";
import { captureViewport, previewSheet, renderSheet } from "./sheet";
import type { PoseState } from "./sheetPlan";
import type { Axis, ModelFile, ModelInfo, PreviewImage, SheetRequest, Unit } from "./types";

export type Controls = RenderOptions & {
  clip: number | null;
  playing: boolean;
  speed: number;
  spin: boolean;
  ortho: boolean;
  upAxis: Axis;
  unit: Unit | "";
};

export const defaults: Controls = {
  shading: "pbr", grid: true, skeleton: false, selected: null,
  clip: null, playing: false, speed: 1, spin: false, ortho: false, upAxis: "Y", unit: "",
};

// Tab-local state deliberately contains no packet, WebGL or DOM references.
export type ModelSession = {
  inspector?: boolean;
  pose?: { camera: Camera; controls: Controls; time: number; clipName?: string };
};

type Callbacks = {
  loadingMaps: (info: ModelInfo) => void;
  orient: (frame: ReturnType<ModelRenderer["render"]>) => void;
  controls: (state: Controls) => void;
  progress: (seconds: number) => void;
  error: (error: unknown) => void;
};
type Contact = { x: number; y: number; pan: boolean };

export function viewportSize(width: number, height: number, ratio: number) {
  // Budget the backing surface separately from CSS world coordinates.
  const scale = Math.min(ratio, 8192 / Math.max(width, height), Math.sqrt(8_388_608 / (width * height)));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), ratio: scale };
}

export class Viewport {
  private renderer = new ModelRenderer();
  private view = camera();
  private state = defaults;
  private observer: ResizeObserver;
  private intersection: IntersectionObserver;
  private abort = new AbortController();
  private contacts = new Map<number, Contact>();
  private visible = true;
  private frame = 0;
  private lastTick = 0;
  private dirty = true;
  private measure = true;
  private width = 0;
  private height = 0;
  private ratio = 1;
  private requested: PoseState = { clip: null, time: 0 };
  private shown: PoseState = this.requested;
  private sampling: Promise<void> | null = null;
  private lastProgress = 0;
  private revision = 0;
  info: ModelInfo | null = null;
  readonly ready: Promise<ModelInfo>;

  constructor(private file: ModelFile, private host: HTMLElement, private callbacks: Callbacks,
              private session?: ModelSession) {
    const { signal } = this.abort;
    const { canvas } = this.renderer;
    host.appendChild(canvas);
    host.addEventListener("pointerdown", this.pointerDown, { signal });
    host.addEventListener("pointermove", this.pointerMove, { signal });
    for (const event of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
      host.addEventListener(event, this.pointerEnd, { signal });
    }
    host.addEventListener("wheel", this.wheel, { passive: false, signal });
    host.addEventListener("contextmenu", e => e.preventDefault(), { signal });
    host.addEventListener("dblclick", () => this.reset(), { signal });
    host.addEventListener("keydown", this.keyDown, { signal });
    canvas.addEventListener("webglcontextlost", () => {
      this.fail(new Error("The graphics context was lost. Reload this preview to continue."));
    }, { signal });
    this.observer = new ResizeObserver(this.resize);
    this.observer.observe(host);
    this.intersection = new IntersectionObserver(([entry]) => {
      this.visible = entry.isIntersecting;
      this.visibility();
    });
    this.intersection.observe(host);
    host.closest(".canvasWorld")?.addEventListener("canvasmotionend", this.resize, { signal });
    window.addEventListener("resize", this.resize, { signal });
    document.addEventListener("visibilitychange", this.visibility, { signal });
    this.ready = this.renderer.load(file, info => {
      if (signal.aborted) throw new DOMException("Model viewer closed", "AbortError");
      this.info = info;
      this.restore(info);
      this.resize();
      if (info.textures.some(t => t.length)) this.callbacks.loadingMaps(info);
    }, () => this.invalidate());
    this.ready.catch(this.fail);
  }

  private fail = (error: unknown) => {
    if (!this.abort.signal.aborted) {
      this.dispose();
      this.callbacks.error(error);
    }
  };

  dispose() {
    if (this.abort.signal.aborted) return;
    if (this.session && this.info) {
      const { clip } = this.state;
      this.session.pose = {
        camera: { ...this.view }, controls: { ...this.state }, time: this.requested.time,
        clipName: clip === null ? undefined : this.info.clips[clip].name,
      };
    }
    this.abort.abort();
    this.observer.disconnect();
    this.intersection.disconnect();
    cancelAnimationFrame(this.frame);
    this.renderer.dispose();
  }

  get elapsed() { return this.requested.time; }

  private restore(info: ModelInfo) {
    const saved = this.session?.pose;
    if (!saved) {
      this.view = camera(info.upAxis ?? "Y");
      this.update({ upAxis: this.view.up });
      return;
    }
    this.view = { ...saved.camera };
    const controls = { ...saved.controls };
    // A regenerated export may reorder clips, shorten one or lose its rig.
    if (controls.clip !== null && info.clips[controls.clip]?.name !== saved.clipName) {
      const index = info.clips.findIndex(clip => clip.name === saved.clipName);
      controls.clip = index < 0 ? null : index;
    }
    controls.playing &&= controls.clip !== null && info.clips[controls.clip].duration > 0;
    controls.skeleton &&= info.joints.length > 0;
    if (!info.joints.some(j => j.node === controls.selected)) controls.selected = null;
    this.state = controls;
    this.callbacks.controls(controls);
    if (controls.clip !== null) this.seek(saved.time);
  }

  private async snapshot() {
    await this.ready;
    // A user can request a sheet immediately after scrubbing. Wait for the
    // latest paused pose, but never block on a continuously playing clip.
    while (!this.state.playing && this.sampling) await this.sampling;
    if (this.abort.signal.aborted) throw new Error("The model viewer closed during capture.");
    return { ...this.state, ...this.shown };
  }

  async sheet(request: SheetRequest) {
    return renderSheet(this.renderer, this.file.path, request, await this.snapshot());
  }

  async preview(layout: PreviewImage["layout"], previous: PreviewImage | null) {
    if (!previous) return previewSheet(this.renderer, this.file.path, { layout }, await this.snapshot());
    // Keep the exact frame when switching sheet layouts during playback.
    const { clipIndex, time, shading, skeleton, upAxis } = previous;
    return previewSheet(this.renderer, this.file.path, {
      layout, clip: clipIndex ?? undefined, time, shading, skeleton, upAxis,
      sourceUnit: previous.model.assumedSourceUnit ?? undefined,
    });
  }

  get rendered() {
    return this.width > 0 && !this.abort.signal.aborted;
  }

  async screenshot(maxWidth: number, maxHeight: number) {
    await this.snapshot();
    if (!this.info || !this.width) throw new Error("Wait for the model viewport to finish rendering.");
    return captureViewport(this.renderer, this.view, this.state, maxWidth, maxHeight, this.ratio);
  }

  private visibility = () => {
    this.lastTick = 0;
    if (this.visible && !document.hidden) this.resize();
    else {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
  };

  private resize = () => {
    this.measure = true;
    this.invalidate();
  };

  private schedule() {
    if (this.info && !this.frame && this.visible && !document.hidden && !this.abort.signal.aborted)
      this.frame = requestAnimationFrame(this.tick);
  }

  private invalidate() {
    this.dirty = true;
    this.schedule();
  }

  private tick = (now: number) => {
    this.frame = 0;
    if (!this.info || this.abort.signal.aborted) return;
    if (this.measure) {
      this.measure = false;
      const { width, height } = this.host.getBoundingClientRect();
      if (width <= 0 || height <= 0) {
        this.lastTick = this.width = 0;
        return;
      }
      const size = viewportSize(width, height, window.devicePixelRatio || 1);
      this.width = size.width;
      this.height = size.height;
      this.ratio = size.ratio;
    }
    if (!this.width) return;
    const elapsed = this.lastTick ? Math.min(0.25, (now - this.lastTick) / 1000) : 0;
    const { spin, playing, clip, speed } = this.state;
    this.lastTick = playing || spin ? now : 0;
    if (spin) {
      this.view.yaw = (this.view.yaw + elapsed * 0.6) % (2 * Math.PI);
      this.dirty = true;
    }
    if (playing && clip !== null && elapsed) {
      const duration = this.info.clips[clip].duration;
      if (duration > 0) {
        this.requested = { clip, time: (this.requested.time + speed * elapsed) % duration };
        void this.sample();
      }
    }
    if (this.dirty) {
      try {
        const frame = this.renderer.render(this.view, this.state, this.width, this.height, this.ratio);
        this.callbacks.orient(frame);
        this.dirty = false;
      } catch (error) {
        this.fail(error);
        return;
      }
    }
    if (playing || spin) this.schedule();
  };

  // At most one sample in flight. Playback presents completed samples,
  // while scrubs and clip switches invalidate replies from previous poses.
  private sample() {
    if (this.sampling || this.abort.signal.aborted) return;
    this.sampling = this.readPose();
  }

  private async readPose() {
    const revision = this.revision;
    const next = this.requested;
    try {
      const pose = await this.renderer.sample(next.clip, next.time);
      if (revision !== this.revision || this.abort.signal.aborted) return;
      this.renderer.setPose(pose, next.clip);
      this.shown = next;
      const now = performance.now();
      if (!this.state.playing || now - this.lastProgress >= 65) {
        this.lastProgress = now;
        this.callbacks.progress(next.time);
      }
      this.invalidate();
    } catch (error) {
      if (revision === this.revision) this.fail(error);
    } finally {
      this.sampling = null;
      if (this.requested !== next) this.sample();
    }
  }

  seek(time: number) {
    const clip = this.state.clip;
    const duration = this.info && clip !== null ? this.info.clips[clip].duration : 0;
    this.revision++;
    this.requested = { clip, time: Math.min(duration, Math.max(time, 0)) };
    this.callbacks.progress(this.requested.time);
    void this.sample();
  }

  update(patch: Partial<Controls>) {
    const state = { ...this.state, ...patch };
    const previous = this.state;
    this.state = state;
    this.view.up = state.upAxis;
    this.view.ortho = state.ortho;
    if (state.ortho !== previous.ortho || state.upAxis !== previous.upAxis) this.view.orbitStart = undefined;
    if (state.spin) beginOrbit(this.view);
    if (state.clip !== previous.clip) this.seek(0);
    if (!state.playing && previous.playing) this.callbacks.progress(this.requested.time);
    this.callbacks.controls(state);
    this.invalidate();
  }

  togglePlayback() {
    const clips = this.info?.clips;
    if (!clips?.length) {
      this.update({ spin: !this.state.spin });
      return;
    }
    const clip = this.state.clip ?? clips.findIndex(c => c.duration > 0);
    if (clip < 0 || !clips[clip].duration) return;
    this.update({ clip, playing: !this.state.playing });
  }

  reset(preset?: Preset) {
    this.view = camera(this.view.up, preset);
    this.update({ ortho: this.view.ortho, spin: false });
  }

  private pointerDown = (e: PointerEvent) => {
    if (!this.info || e.button > 2 || this.contacts.size >= 2) return;
    e.preventDefault();
    this.host.focus({ preventScroll: true });
    this.host.setPointerCapture(e.pointerId);
    this.contacts.set(e.pointerId, { x: e.clientX, y: e.clientY, pan: e.button !== 0 || e.shiftKey });
    this.host.dataset.dragging = "true";
    if (this.state.spin) this.update({ spin: false });
  };

  private pointerMove = (e: PointerEvent) => {
    const point = this.contacts.get(e.pointerId);
    if (!point) return;
    const rect = this.host.getBoundingClientRect();
    if (!rect.height) return;
    const dx = (e.clientX - point.x) / rect.height;
    const dy = (e.clientY - point.y) / rect.height;
    const c = this.view;
    if (this.contacts.size === 2) {
      const other = Array.from(this.contacts.values()).find(p => p !== point)!;
      const before = Math.hypot(point.x - other.x, point.y - other.y);
      const after = Math.hypot(e.clientX - other.x, e.clientY - other.y);
      c.panX += dx;
      c.panY -= dy;
      if (before > 2 && after > 2) zoomAt(c, after / before,
        (e.clientX + other.x - rect.left * 2 - rect.width) / rect.height,
        1 - (e.clientY + other.y - rect.top * 2) / rect.height);
    } else if (point.pan || e.shiftKey) {
      c.panX += 2 * dx;
      c.panY -= 2 * dy;
    } else {
      beginOrbit(c);
      c.yaw -= 4 * dx;
      c.pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, c.pitch + 4 * dy));
    }
    point.x = e.clientX;
    point.y = e.clientY;
    this.invalidate();
  };

  private pointerEnd = (e: PointerEvent) => {
    this.contacts.delete(e.pointerId);
    if (!this.contacts.size) delete this.host.dataset.dragging;
  };

  private wheel = (e: WheelEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = this.host.getBoundingClientRect();
    if (!rect.height) return;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1;
    zoomAt(this.view, Math.exp(-e.deltaY * unit * (e.ctrlKey ? 0.01 : 0.0018)),
      ((e.clientX - rect.left) * 2 - rect.width) / rect.height,
      1 - (e.clientY - rect.top) * 2 / rect.height);
    this.invalidate();
  };

  private keyDown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || !this.info) return;
    if (e.code === "Space") {
      if (!e.repeat) this.togglePlayback();
    } else if (e.key.toLowerCase() === "f") this.reset();
    else if (e.key === "+" || e.key === "=" || e.key === "-")
      zoomAt(this.view, e.key === "-" ? 0.8 : 1.25, 0, 0);
    else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      beginOrbit(this.view);
      this.view.yaw += e.key === "ArrowLeft" ? -Math.PI / 16 : Math.PI / 16;
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      beginOrbit(this.view);
      this.view.pitch = Math.min(Math.PI / 2, Math.max(-Math.PI / 2,
        this.view.pitch + (e.key === "ArrowUp" ? 1 : -1) * Math.PI / 16));
    } else return;
    e.preventDefault();
    e.stopPropagation();
    this.invalidate();
  };
}
