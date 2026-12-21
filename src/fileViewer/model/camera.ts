import type { Axis, Budget, ModelInfo, Vector } from "./types";

// The importer measures the budget at rest. Additional six-float bounds
// travel with animation samples, independently of the inspector's values.
export function poseBounds(info: ModelInfo, pose: Float32Array, skeleton: boolean, clip?: number | null): Budget {
  const offset = info.matrices * 16 + info.weights;
  const animated = pose.length === offset + 6;
  if (!animated && !skeleton) return info.budget;
  const min = info.budget.min.slice() as Vector;
  const max = info.budget.max.slice() as Vector;
  if (animated) {
    for (let k = 0; k < 3; k++) {
      min[k] = pose[offset + k];
      max[k] = pose[offset + 3 + k];
    }
    const framing = clip == null ? null : info.clipBounds[clip];
    // Follow long root-motion clips, e.g. a walk across a whole level.
    // Otherwise keep the framing stable throughout the animation.
    if (framing && Math.hypot(framing[3] - framing[0], framing[4] - framing[1], framing[5] - framing[2])
      <= Math.hypot(...info.budget.dimensions) * 3) {
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], framing[k]);
        max[k] = Math.max(max[k], framing[3 + k]);
      }
    }
  }
  if (skeleton) {
    for (const joint of info.joints) {
      for (let k = 0; k < 3; k++) {
        const v = pose[joint.node * 16 + 12 + k];
        min[k] = Math.min(min[k], v);
        max[k] = Math.max(max[k], v);
      }
    }
  }
  const dimensions = max.map((v, k) => v - min[k]) as Vector;
  return { ...info.budget, min, max, dimensions };
}

export const presets = {
  Front: [0, 0], Back: [Math.PI, 0], Left: [-Math.PI / 2, 0], Right: [Math.PI / 2, 0],
  Top: [0, Math.PI / 2], Bottom: [0, -Math.PI / 2], Iso: [Math.PI / 4, Math.asin(1 / Math.sqrt(3))],
} as const;
export type Preset = keyof typeof presets;
export const positiveAxis: Record<Axis, Record<Axis, Preset>> = {
  X: { X: "Top", Y: "Left", Z: "Front" },
  Y: { X: "Right", Y: "Top", Z: "Front" },
  Z: { X: "Right", Y: "Back", Z: "Top" },
};
export type Camera = {
  yaw: number; pitch: number; zoom: number; panX: number; panY: number;
  ortho: boolean; up: Axis; orbitStart?: { yaw: number; pitch: number };
};
export function camera(up: Axis = "Y", preset?: Preset): Camera {
  const [yaw, pitch] = preset ? presets[preset] : [0.55, 0.32];
  return { yaw, pitch, up, zoom: 1, panX: 0, panY: 0, ortho: !!preset };
}

export function zoomAt(c: Camera, factor: number, x: number, y: number) {
  const zoom = Math.max(0.06, Math.min(120, c.zoom * factor));
  const relative = zoom / c.zoom;
  c.panX = x - (x - c.panX) * relative;
  c.panY = y - (y - c.panY) * relative;
  c.zoom = zoom;
}

// Camera basis expressed in the model's original coordinates. The file's
// axes and dimensions remain intact when changing the preview up axis.
function toModel([x, y, z]: Vector, up: Axis): Vector {
  if (up === "Z") return [x, -z, y];
  if (up === "X") return [y, -x, z];
  return [x, y, z];
}
const dot = (a: Vector, b: Vector) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const extent = (direction: Vector, half: Vector) =>
  Math.abs(direction[0]) * half[0] + Math.abs(direction[1]) * half[1] + Math.abs(direction[2]) * half[2];

export function axes(c: Pick<Camera, "yaw" | "pitch">) {
  const sy = Math.sin(c.yaw), cy = Math.cos(c.yaw), sp = Math.sin(c.pitch), cp = Math.cos(c.pitch);
  const x: Vector = [cy, 0, -sy], y: Vector = [-sy * sp, cp, -cy * sp], z: Vector = [sy * cp, sp, cy * cp];
  return { x, y, z };
}

export function beginOrbit(c: Camera) {
  // Keep the fitted scale of an elevation when the user starts orbiting.
  // The reference angles still allow a new fit after a viewport resize.
  c.orbitStart ??= { yaw: c.yaw, pitch: c.pitch };
}

export function cameraFrame(c: Camera, budget: Budget, aspect: number, fixedHalf?: number) {
  const basis = axes(c);
  const x = toModel(basis.x, c.up), y = toModel(basis.y, c.up), z = toModel(basis.z, c.up);
  const half = budget.dimensions.map(d => d * 0.5) as Vector;
  const center = budget.min.map((lo, i) => lo + half[i]) as Vector;
  const radius = Math.hypot(...half) || 1;
  // Named orthographic views fit a projected box. Sheets share one scale.
  let fit = fixedHalf ?? 1.10 * Math.max(1, 1 / aspect);
  if (c.ortho && fixedHalf === undefined) {
    const ref = c.orbitStart ? axes(c.orbitStart) : basis;
    const width = extent(toModel(ref.x, c.up), half) / aspect;
    const height = extent(toModel(ref.y, c.up), half);
    fit = Math.max(Math.max(width, height) / radius, 0.03) * 1.16;
  }
  const distance = 3.7;
  const unit = 1 / radius;
  const view = new Float32Array([
    x[0] * unit, y[0] * unit, z[0] * unit, 0,
    x[1] * unit, y[1] * unit, z[1] * unit, 0,
    x[2] * unit, y[2] * unit, z[2] * unit, 0,
    -dot(x, center) * unit, -dot(y, center) * unit, -dot(z, center) * unit - distance, 1,
  ]);
  const height = fit / c.zoom;
  const sx = (c.ortho ? 1 : distance) / (height * aspect);
  const sy = sx * aspect;
  const dx = c.panX / aspect, dy = c.panY;
  const near = 0.01, far = 150;
  const projection = new Float32Array(c.ortho ? [
    sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, -2 / (far - near), 0, dx, dy, -(far + near) / (far - near), 1,
  ] : [
    sx, 0, 0, 0, 0, sy, 0, 0, -dx, -dy, -(far + near) / (far - near), -1, 0, 0, -2 * far * near / (far - near), 0,
  ]);
  const ground = half[c.up === "Y" ? 1 : c.up === "Z" ? 2 : 0] / radius;
  return { basis, x, y, z, view, projection, ground, distance, height, fit };
}
