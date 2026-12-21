import { invoke } from "@tauri-apps/api/core";
import { cameraFrame, poseBounds, type Camera } from "./camera";
import { decodeTexture } from "./decode";
import * as shader from "./shaders";
import { modes, type Draw, type Geometry, type Material, type ModelFile, type ModelInfo, type Shading, type TextureSlot } from "./types";

export type RenderOptions = {
  shading: Shading; grid: boolean; skeleton: boolean; selected: number | null;
};
type GL = WebGL2RenderingContext;
type Shape = {
  data: Geometry; vao: WebGLVertexArrayObject; index: WebGLBuffer;
  edges?: WebGLBuffer; edgeCount: number; morph: WebGLTexture | null;
};
type Program = ReturnType<typeof compile>;
type Frame = ReturnType<typeof cameraFrame>;
const disposed = () => new DOMException("Model viewer closed", "AbortError");

function required<T>(value: T | null): T {
  if (value === null) throw new Error("Insufficient GPU resources for this model.");
  return value;
}

function compile(gl: GL, vs: string, fs: string) {
  const program = required(gl.createProgram());
  for (const [type, source] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
    const s = required(gl.createShader(type));
    gl.shaderSource(s, source);
    gl.compileShader(s);
    gl.attachShader(program, s);
    gl.deleteShader(s);
  }
  gl.linkProgram(program);
  const locations = new Map<string, WebGLUniformLocation | null>();
  return {
    program,
    at(name: string) {
      if (!locations.has(name)) locations.set(name, gl.getUniformLocation(program, name));
      return locations.get(name) ?? null;
    },
  };
}

// Submit all shader work before checking link status. On WebKit, asking
// about each shader immediately serializes compilation on the UI thread.
async function finishPrograms(gl: GL, programs: Program[], cancelled: () => boolean) {
  const parallel = gl.getExtension("KHR_parallel_shader_compile");
  if (parallel) {
    gl.flush();
    const deadline = performance.now() + 5000;
    while (programs.some(({ program }) => !gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR))) {
      if (cancelled()) throw disposed();
      if (gl.isContextLost() || performance.now() > deadline) break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }
  for (const { program } of programs) {
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = (gl.getAttachedShaders(program) ?? []).map(s => gl.getShaderInfoLog(s));
      log.push(gl.getProgramInfoLog(program));
      throw new Error("Could not compile the 3D shader. " + log.filter(Boolean).join(" "));
    }
  }
}

function readDirectory(data: ArrayBuffer): ModelInfo {
  if (data.byteLength < 8) throw new Error("Empty model response.");
  const view = new DataView(data);
  const end = view.getUint32(4, true);
  if (view.getUint32(0) !== 0x41334431 || end < 8 || end >= data.byteLength) {
    throw new Error("Unsupported model data. Restart the app and reopen the model.");
  }
  return JSON.parse(new TextDecoder().decode(new Uint8Array(data, end))) as ModelInfo;
}

const slots = ["base", "metalRough", "normal", "ao", "emission", "roughnessMap", "metallicMap", "opacityMap"] as const;
const units = ["uBase", "uMetal", "uNormal", "uAO", "uEmissive", "uRoughnessMap", "uMetallicMap", "uOpacityMap",
  "uBones", "uMorph"];
const bonesUnit = slots.length, morphUnit = slots.length + 1;

export class ModelRenderer {
  readonly canvas = document.createElement("canvas");
  readonly id = crypto.randomUUID();
  info!: ModelInfo;
  private gl!: GL;
  private main!: Program;
  private background!: Program;
  private bones!: Program;
  private shapes: Shape[] = [];
  private textures: (WebGLTexture | null)[] = [];
  private samplers = new Map<string, WebGLSampler>();
  private fallback!: WebGLTexture;
  private palette!: WebGLTexture;
  private paletteData = new Float32Array(0);
  private skeleton!: WebGLBuffer;
  private markers = new Float32Array(0);
  private rest = new Float32Array(0);
  private current = new Float32Array(0);
  private playbackClip: number | null = null;
  private draws: Draw[] = [];
  private usesPalette = false;
  private readonly lifetime = new AbortController();
  private get disposed() { return this.lifetime.signal.aborted; }
  private readonly transforms = new Float32Array(slots.length * 4);
  private readonly params = new Float32Array(slots.length * 2);

  async load(file: ModelFile, geometryReady?: (info: ModelInfo) => void, textureReady?: () => void) {
    const bytes = await invoke<ArrayBuffer>("open_model", { id: this.id, ...file });
    if (this.disposed) {
      void invoke("release_model", { id: this.id }).catch(() => { });
      throw disposed();
    }
    const info = this.info = readDirectory(bytes);
    const gl = this.canvas.getContext("webgl2", {
      alpha: false, depth: true, stencil: false, antialias: true, preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error("WebGL 2 is unavailable. Enable graphics acceleration to view 3D models.");
    this.gl = gl;
    this.main = compile(gl, shader.vertex, shader.fragment);
    this.background = compile(gl, shader.backgroundVertex, shader.backgroundFragment);
    this.bones = compile(gl, shader.boneVertex, shader.boneFragment);
    await finishPrograms(gl, [this.main, this.background, this.bones], () => this.disposed);
    if (this.disposed) throw disposed();
    this.skeleton = required(gl.createBuffer());
    this.markers = new Float32Array(info.joints.length * 12);
    this.fallback = required(gl.createTexture());
    gl.bindTexture(gl.TEXTURE_2D, this.fallback);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.useProgram(this.main.program);
    units.forEach((name, slot) => gl.uniform1i(this.main.at(name), slot));
    this.usesPalette = info.draws.some(d => d.palette !== null || d.instances > 1);
    this.draws = info.draws.slice().sort((a, b) => Number(!!this.material(a)?.blend) - Number(!!this.material(b)?.blend));
    const rows = Math.max(1, Math.ceil(info.matrices / 64));
    this.paletteData = new Float32Array(this.usesPalette ? 1024 * rows : 0);
    this.palette = this.usesPalette ? this.floatTexture(256, rows, null) : this.fallback;
    this.rest = new Float32Array(bytes, info.pose, info.matrices * 16 + info.weights).slice();
    this.setPose(this.rest);
    const maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    for (const g of info.geometry) this.shapes.push(this.upload(bytes, g, maxTextureSize));
    gl.bindVertexArray(null);
    if (gl.getError() !== gl.NO_ERROR) throw new Error("GPU could not upload this mesh. Try exporting a smaller model.");
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    geometryReady?.(info);
    // Browser decoders receive only the raster bytes whose dimensions and
    // file signatures the Rust importer has checked. Never fetch model URLs.
    for (const tex of info.textures) {
      if (this.disposed) throw disposed();
      if (!tex.length) {
        this.textures.push(null);
        continue;
      }
      let pixels: ImageBitmap | ArrayBuffer | undefined;
      try {
        const { previewWidth, previewHeight } = tex;
        if (previewWidth > maxTextureSize || previewHeight > maxTextureSize) throw new Error();
        pixels = await decodeTexture(bytes, tex, this.lifetime.signal);
        if (this.disposed) throw disposed();
        const texture = required(gl.createTexture());
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        if (pixels instanceof ArrayBuffer) {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, previewWidth, previewHeight, 0,
            gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(pixels));
        } else {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        }
        gl.generateMipmap(gl.TEXTURE_2D);
        if (gl.getError() !== gl.NO_ERROR) {
          gl.deleteTexture(texture);
          throw new Error("Texture upload failed.");
        }
        this.textures.push(texture);
        textureReady?.();
      } catch {
        if (this.disposed) throw disposed();
        tex.previewWidth = tex.previewHeight = 0;
        this.textures.push(null);
        info.warnings.push("Could not decode " + tex.name + ". Using material factors.");
      } finally {
        if (pixels && !(pixels instanceof ArrayBuffer)) pixels.close();
      }
    }
    return info;
  }

  private floatTexture(width: number, height: number, data: Float32Array<ArrayBuffer> | null) {
    const gl = this.gl;
    const texture = required(gl.createTexture());
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, data);
    return texture;
  }

  private upload(buffer: ArrayBuffer, g: Geometry, limit: number): Shape {
    const gl = this.gl;
    const vao = required(gl.createVertexArray());
    gl.bindVertexArray(vao);
    const vertex = required(gl.createBuffer());
    gl.bindBuffer(gl.ARRAY_BUFFER, vertex);
    gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(buffer, g.position, g.indices - g.position), gl.STATIC_DRAW);
    const bind = (index: number, at: number | null, width: number, type: number = gl.FLOAT) => {
      if (at === null) return;
      gl.enableVertexAttribArray(index);
      if (type === gl.UNSIGNED_SHORT) gl.vertexAttribIPointer(index, width, type, 0, at - g.position);
      else gl.vertexAttribPointer(index, width, type, type === gl.UNSIGNED_BYTE, 0, at - g.position);
    };
    bind(0, g.position, 3);
    bind(1, g.normal, 3);
    bind(2, g.uv, 2);
    bind(3, g.uv1, 2);
    bind(4, g.color, 4, gl.UNSIGNED_BYTE);
    bind(5, g.joints[0], 4, gl.UNSIGNED_SHORT);
    bind(6, g.weights[0], 4);
    bind(7, g.joints[1], 4, gl.UNSIGNED_SHORT);
    bind(8, g.weights[1], 4);
    bind(9, g.tangent, 4);
    const index = required(gl.createBuffer());
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, index);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(buffer, g.indices, g.count), gl.STATIC_DRAW);
    let morph: WebGLTexture | null = null;
    if (g.targets) {
      const pixels = g.morphStride * g.vertices * g.targets;
      const width = Math.min(pixels, 2048, limit);
      const height = Math.ceil(pixels / width);
      if (height > limit) throw new Error("Morph textures exceed this device's limits.");
      let values = new Float32Array(buffer, g.morph, pixels * 4);
      if (width * height !== pixels) {
        const padded = new Float32Array(width * height * 4);
        padded.set(values);
        values = padded;
      }
      morph = this.floatTexture(width, height, values);
    }
    return { data: g, vao, index, edgeCount: 0, morph };
  }

  private edges(shape: Shape) {
    const gl = this.gl;
    if (!shape.edges) {
      // Only wireframe needs these indices. Avoid retaining the whole import
      // packet or a second copy of the mesh while viewing a shaded model.
      const source = new Uint32Array(shape.data.count);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, shape.index);
      gl.getBufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, source);
      const lines = new Uint32Array(source.length * 2);
      for (let k = 0, i = 0; k < source.length; k += 3) {
        const a = source[k], b = source[k + 1], c = source[k + 2];
        lines[i++] = a;
        lines[i++] = b;
        lines[i++] = b;
        lines[i++] = c;
        lines[i++] = c;
        lines[i++] = a;
      }
      shape.edges = required(gl.createBuffer());
      shape.edgeCount = lines.length;
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, shape.edges);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, lines, gl.STATIC_DRAW);
    } else gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, shape.edges);
  }

  get pose() { return this.current; }
  async sample(clip: number | null, time: number) {
    if (clip === null) return this.rest;
    const bytes = await invoke<ArrayBuffer>("sample_model_pose", { id: this.id, clip, time });
    if (this.disposed) throw disposed();
    const pose = new Float32Array(bytes);
    if (pose.length !== this.rest.length + 6) throw new Error("Unexpected animation sample length.");
    return pose;
  }

  setPose(pose: Float32Array<ArrayBuffer>, clip?: number | null) {
    if (this.disposed) throw disposed();
    if (clip !== undefined) this.playbackClip = clip;
    this.current = pose;
    if (this.usesPalette) {
      const gl = this.gl;
      this.paletteData.set(pose.subarray(0, this.info.matrices * 16));
      gl.activeTexture(gl.TEXTURE0 + bonesUnit);
      gl.bindTexture(gl.TEXTURE_2D, this.palette);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, this.paletteData.length / 1024, gl.RGBA, gl.FLOAT, this.paletteData);
      gl.activeTexture(gl.TEXTURE0);
    }
  }

  private material(draw: Draw) {
    return draw.material === null ? null : this.info.materials[draw.material];
  }

  private sampler(slot: TextureSlot) {
    const gl = this.gl;
    const key = slot.wrap.join("/") + (slot.nearest ? "n" : "l");
    let sampler = this.samplers.get(key);
    if (!sampler) {
      sampler = required(gl.createSampler());
      gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, slot.nearest ? gl.NEAREST_MIPMAP_NEAREST : gl.LINEAR_MIPMAP_LINEAR);
      gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, slot.nearest ? gl.NEAREST : gl.LINEAR);
      gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, slot.wrap[0]);
      gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, slot.wrap[1]);
      this.samplers.set(key, sampler);
    }
    return sampler;
  }

  private bindMaterial(m: Material | null, g: Geometry) {
    const gl = this.gl, u = this.main.at;
    const c = m?.color ?? (g.color !== null ? [1, 1, 1, 1] : [.55, .64, .74, 1]);
    gl.uniform4fv(u("uColor"), c);
    gl.uniform4f(u("uPbr"), m?.metallic ?? 0, m?.roughness ?? .54, m?.alphaCutoff ?? 0, m?.normalScale ?? 1);
    gl.uniform3fv(u("uEmission"), m?.emissive ?? [0, 0, 0]);
    gl.uniform1f(u("uOcclusion"), m?.occlusionStrength ?? 1);
    gl.uniform1i(u("uUnlit"), m?.unlit ? 1 : 0);
    gl.uniform1i(u("uBlend"), m?.blend ? 1 : 0);
    for (let i = 0; i < slots.length; i++) {
      const s = m?.[slots[i]];
      const tex = s && (s.uv === 0 ? g.uv !== null : s.uv === 1 && g.uv1 !== null) ? this.textures[s.image] : null;
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, tex ?? this.fallback);
      gl.bindSampler(i, s && tex ? this.sampler(s) : null);
      this.params[2 * i] = s && tex ? s.uv : -1;
      if (s && tex) {
        this.transforms.set(s.offset, i * 4);
        this.transforms.set(s.scale, i * 4 + 2);
        this.params[2 * i + 1] = s.rotation;
      }
    }
    gl.uniform4fv(u("uTransform[0]"), this.transforms);
    gl.uniform2fv(u("uParams[0]"), this.params);
  }

  private applyCamera(program: Program, frame: Frame) {
    const gl = this.gl;
    gl.useProgram(program.program);
    gl.uniformMatrix4fv(program.at("uView"), false, frame.view);
    gl.uniformMatrix4fv(program.at("uProj"), false, frame.projection);
  }

  private drawSkeleton(frame: Frame, selected: number | null, pixelRatio: number) {
    const { joints } = this.info;
    if (!joints.length) return;
    const gl = this.gl, u = this.bones.at;
    this.applyCamera(this.bones, frame);
    gl.disable(gl.DEPTH_TEST);
    let at = 0;
    const add = (node: number, highlight: boolean) => {
      const offset = node * 16 + 12;
      for (let i = 0; i < 3; i++) this.markers[at++] = this.current[offset + i];
      this.markers[at++] = highlight ? 1 : 0;
    };
    for (const j of joints) {
      if (j.parent === null) continue;
      add(j.parent, j.parent === selected || j.node === selected);
      add(j.node, j.parent === selected || j.node === selected);
    }
    const count = at / 4;
    for (const j of joints) add(j.node, j.node === selected);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.skeleton);
    gl.bufferData(gl.ARRAY_BUFFER, this.markers, gl.DYNAMIC_DRAW);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
    gl.enableVertexAttribArray(0);
    gl.uniform1f(u("uPointSize"), 7 * pixelRatio);
    gl.uniform1i(u("uPoint"), 0);
    gl.drawArrays(gl.LINES, 0, count);
    gl.uniform1i(u("uPoint"), 1);
    gl.drawArrays(gl.POINTS, count, joints.length);
    gl.disableVertexAttribArray(0);
  }

  private paint(camera: Camera, options: RenderOptions, width: number, height: number, pixelRatio: number, fit?: number) {
    const gl = this.gl;
    if (this.disposed || gl.isContextLost()) throw new Error("The 3D graphics context was lost.");
    const aspect = width / height;
    const bounds = poseBounds(this.info, this.current, options.skeleton, fit === undefined ? this.playbackClip : null);
    const frame = cameraFrame(camera, bounds, aspect, fit);
    const bg = this.background.at;
    gl.viewport(0, 0, width, height);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.bindVertexArray(null);
    gl.useProgram(this.background.program);
    gl.uniform3fv(bg("uRight"), frame.basis.x);
    gl.uniform3fv(bg("uUp"), frame.basis.y);
    gl.uniform3fv(bg("uBack"), frame.basis.z);
    gl.uniform2f(bg("uPan"), camera.panX, camera.panY);
    gl.uniform4f(bg("uFloor"), aspect, frame.height, frame.distance, frame.ground);
    gl.uniform1i(bg("uGrid"), options.grid ? 1 : 0);
    gl.uniform1i(bg("uOrtho"), camera.ortho ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    const u = this.main.at;
    this.applyCamera(this.main, frame);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.uniform1i(u("uOrtho"), camera.ortho ? 1 : 0);
    gl.uniform1f(u("uPointSize"), Math.min(14, Math.max(1.6, 2.4 * pixelRatio * Math.sqrt(camera.zoom))));
    gl.vertexAttrib4f(4, 1, 1, 1, 1);
    gl.vertexAttribI4ui(5, 0, 0, 0, 0);
    gl.vertexAttribI4ui(7, 0, 0, 0, 0);
    gl.vertexAttrib4f(8, 0, 0, 0, 0);
    gl.vertexAttrib4f(9, 0, 0, 0, 0);
    gl.activeTexture(gl.TEXTURE0 + bonesUnit);
    gl.bindTexture(gl.TEXTURE_2D, this.palette);
    const wire = options.shading === "wireframe";
    if (wire) {
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(1, 1);
    }
    for (let pass = 0; pass < (wire ? 2 : 1); pass++) {
      if (pass) gl.disable(gl.POLYGON_OFFSET_FILL);
      let mode = -1;
      let transparent = false;
      let bound: Material | null | undefined;
      let previousUV = -1;
      for (const draw of this.draws) {
        const shape = this.shapes[draw.geometry];
        const g = shape.data;
        if (pass && g.mode !== "triangles") continue;
        const nextMode = wire && (pass || g.mode !== "triangles") ? 5 : modes.indexOf(options.shading);
        if (nextMode !== mode) {
          mode = nextMode;
          gl.uniform1i(u("uMode"), mode);
        }
        gl.bindVertexArray(shape.vao);
        const m = this.material(draw);
        if (!wire && g.mode === "triangles") {
          if (m && !m.doubleSided) gl.enable(gl.CULL_FACE);
          else gl.disable(gl.CULL_FACE);
          // gl_FrontFacing also controls the sign of a two-sided normal.
          const k = draw.node * 16, p = this.current;
          const det = p[k] * (p[k + 5] * p[k + 10] - p[k + 6] * p[k + 9])
            - p[k + 4] * (p[k + 1] * p[k + 10] - p[k + 2] * p[k + 9])
            + p[k + 8] * (p[k + 1] * p[k + 6] - p[k + 2] * p[k + 5]);
          gl.frontFace(det < 0 && draw.palette === null ? gl.CW : gl.CCW);
        } else {
          gl.disable(gl.CULL_FACE);
          gl.frontFace(gl.CCW);
        }
        if (options.shading === "pbr" && m?.blend && !transparent) {
          transparent = true;
          gl.enable(gl.BLEND);
          gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          gl.depthMask(false);
        }
        const uvKey = (g.uv !== null ? 1 : 0) + (g.uv1 !== null ? 2 : 0) + (g.color !== null ? 4 : 0);
        if (bound !== m || previousUV !== uvKey) {
          this.bindMaterial(m, g);
          bound = m;
          previousUV = uvKey;
        }
        gl.uniform1i(u("uUV"), g.missingUv ? 0 : 1);
        gl.uniform1i(u("uPoint"), g.mode === "points" ? 1 : 0);
        gl.uniformMatrix4fv(u("uModel"), false, this.current, draw.node * 16, 16);
        gl.uniform1i(u("uPalette"), draw.palette ?? -1);
        gl.uniform1i(u("uInstanceStart"), draw.instances > 1 ? draw.node : -1);
        gl.uniform1i(u("uTargets"), g.targets);
        gl.activeTexture(gl.TEXTURE0 + morphUnit);
        gl.bindTexture(gl.TEXTURE_2D, shape.morph ?? this.fallback);
        if (g.targets) {
          gl.uniform1i(u("uMorphStride"), g.morphStride);
          gl.uniform1i(u("uCount"), g.vertices);
          gl.uniform1fv(u("uWeights[0]"), this.current, this.info.matrices * 16 + draw.weights, g.targets);
        }
        if (pass) this.edges(shape);
        else gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, shape.index);
        const topology = pass || g.mode === "lines" ? gl.LINES : g.mode === "points" ? gl.POINTS : gl.TRIANGLES;
        const count = pass ? shape.edgeCount : g.count;
        if (draw.instances > 1) gl.drawElementsInstanced(topology, count, gl.UNSIGNED_INT, 0, draw.instances);
        else gl.drawElements(topology, count, gl.UNSIGNED_INT, 0);
      }
    }
    gl.bindVertexArray(null);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    if (options.skeleton) this.drawSkeleton(frame, options.selected, pixelRatio);
    return frame;
  }

  render(camera: Camera, options: RenderOptions, width: number, height: number, ratio: number) {
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    return this.paint(camera, options, width, height, ratio);
  }

  // Readback happens only for explicit screenshots. Render to a private FBO
  // so an agent capture cannot move or resize the user's live viewport.
  capture(camera: Camera, options: RenderOptions, width: number, height: number,
    fit?: number, scale = 1, pixelRatio = 1) {
    const gl = this.gl;
    const buffers: WebGLRenderbuffer[] = [];
    const targets: WebGLFramebuffer[] = [];
    const attach = (w: number, h: number, format: number, attachment: number) => {
      const rb = required(gl.createRenderbuffer());
      buffers.push(rb);
      gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
      gl.renderbufferStorage(gl.RENDERBUFFER, format, w, h);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, attachment, gl.RENDERBUFFER, rb);
    };
    const target = (w: number, h: number, depth: boolean) => {
      const fbo = required(gl.createFramebuffer());
      targets.push(fbo);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      attach(w, h, gl.RGBA8, gl.COLOR_ATTACHMENT0);
      if (depth) attach(w, h, gl.DEPTH_COMPONENT24, gl.DEPTH_ATTACHMENT);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
        throw new Error("Could not allocate model capture.");
      return fbo;
    };
    try {
      const w = width * scale, h = height * scale;
      const source = target(w, h, true);
      this.paint(camera, options, w, h, scale * pixelRatio, fit);
      // Resolve and invert on the GPU. Each panel is read once at final
      // resolution, without copying a mutable 2D canvas between angles.
      const output = target(width, height, false);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, source);
      gl.blitFramebuffer(0, 0, w, h, 0, height, width, 0, gl.COLOR_BUFFER_BIT, gl.LINEAR);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, output);
      const data = new Uint8ClampedArray(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, data);
      if (gl.getError() !== gl.NO_ERROR) throw new Error("Model capture failed. Reduce the sheet size and try again.");
      return new ImageData(data, width, height);
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      targets.forEach(target => gl.deleteFramebuffer(target));
      buffers.forEach(buffer => gl.deleteRenderbuffer(buffer));
    }
  }

  dispose() {
    if (this.disposed) return;
    this.lifetime.abort();
    void invoke("release_model", { id: this.id }).catch(() => { });
    if (this.gl) {
      // The context belongs to this canvas alone, including all programs,
      // buffers, VAOs, renderbuffers, textures and samplers.
      this.gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
    this.canvas.remove();
  }
}
