import { Channel, invoke } from "@tauri-apps/api/core";
import { followSurface } from "./surface";
import type { Command, MediaInfo, MediaSession, MediaViewerHandle, Snapshot } from "./types";

export type Source = { path: string; root: string; target: string | null };
type Handlers = {
  onOpen: (info: MediaInfo) => void;
  onState: (state: Snapshot, clockSample: boolean) => void;
  onHide: () => void;
  onError: (message: string) => void;
};

async function release(id: string) {
  await invoke("release_media", { id }).catch(() => {});
}

export class NativePlayer implements MediaViewerHandle {
  private disposed = false;
  private unproject?: () => void;
  private channel?: Channel<Snapshot>;
  private info?: MediaInfo;
  private revision = 0;
  private scrubTick = 0;
  private pendingTime = 0;
  state?: Snapshot;
  error: string | null = null;

  constructor(
    private source: Source, private session: MediaSession, private handlers: Handlers,
  ) {}

  get path() { return this.source.path; }
  get target() { return this.source.target; }
  get loaded() { return !!this.state?.ready && !this.error; }

  private fail = (error: unknown) => {
    if (this.disposed || this.error) return;
    this.error = String(error);
    this.handlers.onError(this.error);
    this.disconnect();
  };

  async attach(root: HTMLElement, surface: HTMLElement) {
    if (this.disposed) return;
    try {
      const file = await invoke<MediaInfo>("open_media", { ...this.source });
      if (this.disposed) return void release(file.id);
      this.info = file;
      this.handlers.onOpen(file);
      if (this.disposed) return;
      const events = this.channel = new Channel<Snapshot>();
      events.onmessage = state => {
        if (this.disposed || this.error) return;
        if (state.error) return this.fail(state.error);
        // A preview or clock sample can still be in the IPC channel when
        // the user releases the slider. Never rewind a newer command.
        if (state.revision < this.revision) return;
        this.state = state;
        this.session.settings = state.settings;
        if (state.duration) this.session.time = state.ended ? 0 : state.time;
        this.handlers.onState(state, true);
      };
      await invoke("attach_media", {
        id: file.id, events, time: this.session.time ?? 0,
        settings: this.session.settings ?? { speed: 1, muted: false, volume: 1, repeat: false },
      });
      if (this.disposed || this.error) return;
      this.unproject = followSurface(file.id, root, surface, () => {
        this.handlers.onHide();
        this.send({ kind: "pause" });
      }, this.fail);
    } catch (e) {
      this.fail(e);
    }
  }

  send(command: Command) {
    if (this.disposed || !this.info || this.error) return;
    if (command.kind !== "scrub" && command.kind !== "settings") {
      cancelAnimationFrame(this.scrubTick);
      this.scrubTick = 0;
    }
    const revision = ++this.revision;
    void invoke("media_control", { id: this.info.id, command, revision }).catch(this.fail);
    if (command.kind === "settings" && this.state) {
      // Controlled inputs otherwise spring back to the last decoder
      // acknowledgement on every pointer event. Keep the clock running.
      this.session.settings = command.value;
      this.state = { ...this.state, revision, settings: command.value };
      this.handlers.onState(this.state, false);
    }
  }

  scrub(time: number) {
    this.pendingTime = time;
    if (this.scrubTick) return;
    this.scrubTick = requestAnimationFrame(() => {
      this.scrubTick = 0;
      this.send({ kind: "scrub", time: this.pendingTime });
    });
  }

  summary() {
    const s = this.state;
    if (!this.info || !s?.ready) return null;
    const { frame, frameCount, fps, time, duration, playing, width, height, reads, hits, fetched } = s;
    return {
      kind: width ? "video" as const : "audio" as const, tags: this.info.tags,
      frame, frameCount, fps, time, duration, playing, width, height,
      stream: this.target == null ? null : { reads, hits, fetched },
    };
  }

  readyForCapture() {
    return !!this.state?.width && !this.state.seeking && !this.state.waiting;
  }

  async capture(width: number, height: number) {
    if (!this.info || !this.state || !this.readyForCapture()) throw new Error("Wait for a decoded video frame.");
    const { width: sourceWidth, height: sourceHeight } = this.state;
    const bytes = await invoke<ArrayBuffer>("media_frame", {
      id: this.info.id, width: Math.min(width, 4096), height: Math.min(height, 4096),
    });
    if (this.disposed) throw new Error("Media tab closed during capture.");
    const png = new DataView(bytes);
    if (png.byteLength < 24 || png.getUint32(0) !== 0x89504e47) throw new Error("Invalid frame capture.");
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(new Error("Cannot encode captured frame."));
      reader.readAsDataURL(new Blob([bytes], { type: "image/png" }));
    });
    return { data, sourceWidth, sourceHeight, width: png.getUint32(16), height: png.getUint32(20) };
  }

  private disconnect() {
    cancelAnimationFrame(this.scrubTick);
    this.unproject?.();
    this.unproject = undefined;
    if (this.channel) this.channel.onmessage = () => {};
    if (this.info) void release(this.info.id);
    this.info = undefined;
  }

  dispose() {
    this.disposed = true;
    this.disconnect();
  }
}
